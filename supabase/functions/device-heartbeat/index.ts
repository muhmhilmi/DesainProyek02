import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
const supabase=createClient(Deno.env.get('SUPABASE_URL')!,Deno.env.get('SUPABASE_SECRET_KEY')??Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
const json=(b:unknown,s=200)=>new Response(JSON.stringify(b),{status:s,headers:{'content-type':'application/json','cache-control':'no-store'}})
async function sha256(v:string){const h=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v));return [...new Uint8Array(h)].map(x=>x.toString(16).padStart(2,'0')).join('')}
Deno.serve(async req=>{
 if(req.method!=='POST') return json({error:'method_not_allowed'},405)
 const requestId=req.headers.get('x-request-id')??crypto.randomUUID()
 try{
  const p=await req.json(); const id=String(p.device_id??''); const key=req.headers.get('x-device-key')??''
  if(!id||!key) return json({error:'device_authentication_required',request_id:requestId},401)
  const {data:d,error:e}=await supabase.from('devices').select('device_id,api_key_hash').eq('device_id',id).maybeSingle(); if(e) throw e
  if(!d||(await sha256(key))!==d.api_key_hash) return json({error:'device_authentication_failed',request_id:requestId},401)
  const now=new Date().toISOString()
  const {error:u}=await supabase.from('devices').update({last_seen:now,last_received_at:now,last_buffered_records:Number.isInteger(p.buffered_records)?p.buffered_records:0,firmware_version:p.firmware_version??undefined,ip_address:p.ip_address??undefined}).eq('device_id',id); if(u) throw u
  await supabase.from('events').insert({type:'device.heartbeat',device_id:id,payload:{firmware_version:p.firmware_version??null,buffered_records:p.buffered_records??null},request_id:requestId})
  return json({ok:true,timestamp:now,request_id:requestId})
 }catch(e){return json({error:e instanceof Error?e.message:'heartbeat_failed',request_id:requestId},400)}
})
