import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SECRET_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
)

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
})

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const clamp = (v:number,min:number,max:number) => Math.max(min,Math.min(max,v))

function derive(payload:any) {
  const ax = finite(payload.accel_x_mps2) ? payload.accel_x_mps2 : null
  const ay = finite(payload.accel_y_mps2) ? payload.accel_y_mps2 : null
  const az = finite(payload.accel_z_mps2) ? payload.accel_z_mps2 : null
  const tilt = finite(payload.tilt_deg) ? Math.abs(payload.tilt_deg) :
    (ax !== null && ay !== null && az !== null ? Math.max(
      Math.abs(Math.atan2(ay, Math.sqrt(ax*ax + az*az)) * 180 / Math.PI),
      Math.abs(Math.atan2(-ax, az) * 180 / Math.PI)
    ) : null)
  const vibration = finite(payload.vibration_mps2) ? Math.max(0,payload.vibration_mps2) :
    (ax !== null && ay !== null && az !== null ? Math.abs(Math.sqrt(ax*ax+ay*ay+az*az)-9.80665) : null)
  return {...payload, tilt_deg: tilt, vibration_mps2: vibration}
}

function score(value:number|null, t:any) {
  if (!finite(value)) return null
  if (value <= t.warn) return 25*value/Math.max(t.warn,1e-9)
  if (value <= t.alert) return 25+25*(value-t.warn)/Math.max(t.alert-t.warn,1e-9)
  if (value <= t.critical) return 50+25*(value-t.alert)/Math.max(t.critical-t.alert,1e-9)
  return 100
}

function risk(p:any) {
  // Prototype rule engine. Thresholds remain explicit and must be calibrated experimentally.
  const thresholds = {
    tilt_deg:{warn:1.5,alert:3,critical:5},
    soil_moisture_pct:{warn:60,alert:75,critical:90},
    rain_rate_mm_h:{warn:20,alert:40,critical:70},
    vibration_mps2:{warn:.8,alert:1.5,critical:3},
  }
  const entries:any[] = [
    ['tilt_deg',p.tilt_deg,thresholds.tilt_deg,.45],
    ['soil_moisture_pct',p.soil_moisture_pct,thresholds.soil_moisture_pct,.35],
    ['rain_rate_mm_h',p.rain_rate_mm_h,thresholds.rain_rate_mm_h,.10],
    ['vibration_mps2',p.vibration_mps2,thresholds.vibration_mps2,.10],
  ]
  let weighted=0,total=0; const factors:any={}
  for (const [key,value,t,w] of entries) { const s=score(value,t); if(s===null) continue; factors[key]={value,score:Math.round(s),weight:w}; weighted += s*w; total += w }
  if(!total) return {score:null,status:'belum_ada_data',factors}
  const s=Math.round(weighted/total)
  return {score:s,status:s<=25?'aman':s<=50?'waspada':s<=75?'siaga':'awas',factors}
}

async function sha256(value:string) {
  const bytes = new TextEncoder().encode(value)
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(hash)].map(b=>b.toString(16).padStart(2,'0')).join('')
}

Deno.serve(async (req) => {
  if(req.method !== 'POST') return json({error:'method_not_allowed'},405)
  const requestId = req.headers.get('x-request-id') ?? crypto.randomUUID()
  try {
    const payload = await req.json()
    const deviceId = String(payload.device_id ?? '').trim()
    const deviceKey = req.headers.get('x-device-key') ?? ''
    if(!deviceId || !deviceKey) return json({error:'device_authentication_required',request_id:requestId},401)

    const {data:device,error:deviceError} = await supabase.from('devices').select('device_id,api_key_hash').eq('device_id',deviceId).maybeSingle()
    if(deviceError) throw deviceError
    if(!device || (await sha256(deviceKey)) !== device.api_key_hash) return json({error:'device_authentication_failed',request_id:requestId},401)

    const enriched = derive(payload)
    const r = risk(enriched)
    const normalized = {
      ...enriched,
      event_id: String(payload.event_id ?? crypto.randomUUID()),
      message_type: String(payload.message_type ?? 'telemetry'),
      score:r.score,
      status:r.status,
      factors:r.factors,
      data_quality: {
        derived_values:{tilt: enriched.tilt_deg !== payload.tilt_deg, vibration: enriched.vibration_mps2 !== payload.vibration_mps2},
        calibrated:{soil: enriched.soil_moisture_pct != null, rain: enriched.rain_rate_mm_h != null, battery: enriched.battery_pct != null}
      }
    }

    const {data:row,error} = await supabase.rpc('ingest_telemetry',{p_payload:normalized})
    if(error) {
      if(String(error.message).includes('sequence_rejected')) return json({error:error.message,request_id:requestId},409)
      throw error
    }

    // Alert lifecycle is intentionally derived from persisted telemetry, not from the browser.
    const ruleCode = row.status === 'awas' ? 'RISK_AWAS' : row.status === 'siaga' ? 'RISK_SIAGA' : null
    if (ruleCode) {
      const severity = row.status === 'awas' ? 'critical' : 'warning'
      const message = row.status === 'awas' ? 'Risk Index berada pada level AWAS.' : 'Risk Index berada pada level SIAGA.'
      const {data:existing} = await supabase.from('alerts').select('id,count,state').eq('device_id',deviceId).eq('rule_code',ruleCode).in('state',['active','acknowledged']).maybeSingle()
      if(existing) {
        await supabase.from('alerts').update({last_seen:row.timestamp,count:(existing.count ?? 0)+1,score:row.score,latest_value:row.tilt_deg,message}).eq('id',existing.id)
      } else {
        const {data:created,error:alertError} = await supabase.from('alerts').insert({device_id:deviceId,rule_code:ruleCode,severity,state:'active',message,score:row.score,latest_value:row.tilt_deg}).select().single()
        if(!alertError) await supabase.from('events').insert({type:'alert.created',device_id:deviceId,rule_code:ruleCode,payload:{alert_id:created.id,severity,message},request_id:requestId})
      }
    }

    return json({accepted:true,event_id:row.event_id,sequence:row.sequence,timestamp:row.timestamp,score:row.score,status:row.status,request_id:requestId})
  } catch(error) {
    return json({error:error instanceof Error ? error.message : 'invalid_request',request_id:requestId},400)
  }
})
