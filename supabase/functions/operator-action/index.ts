import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SECRET_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
)
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json','cache-control':'no-store'}})

Deno.serve(async req=>{
  if(req.method!=='POST') return json({error:'method_not_allowed'},405)
  const requestId=req.headers.get('x-request-id')??crypto.randomUUID()
  try{
    const token=(req.headers.get('authorization')??'').replace(/^Bearer\s+/i,'')
    if(!token) return json({error:'authentication_required',request_id:requestId},401)
    const {data:{user},error:userError}=await supabase.auth.getUser(token)
    if(userError||!user) return json({error:'invalid_session',request_id:requestId},401)
    const {data:role}=await supabase.from('operator_roles').select('role').eq('user_id',user.id).maybeSingle()
    if(!role || !['operator','admin'].includes(role.role)) return json({error:'operator_role_required',request_id:requestId},403)
    const p=await req.json(); const id=String(p.alert_id??''); const next=String(p.state??'')
    if(!id || !['acknowledged','resolved'].includes(next)) return json({error:'invalid_action',request_id:requestId},400)
    const patch:any=next==='acknowledged'
      ? {state:next,acknowledged_by:user.email??user.id,acknowledged_at:new Date().toISOString()}
      : {state:next,resolved_by:user.email??user.id,resolved_at:new Date().toISOString()}
    const {data:alert,error:updateError}=await supabase.from('alerts').update(patch).eq('id',id).neq('state','resolved').select().single()
    if(updateError) throw updateError
    await supabase.from('audit_logs').insert({actor:user.email??user.id,action:`alert.${next}`,target:{type:'alert',id,device_id:alert.device_id},metadata:{role:role.role},request_id:requestId})
    await supabase.from('events').insert({type:`alert.${next}`,device_id:alert.device_id,payload:{alert_id:id,actor:user.email??user.id},request_id:requestId})
    return json({ok:true,alert,request_id:requestId})
  }catch(e){return json({error:e instanceof Error?e.message:'action_failed',request_id:requestId},400)}
})
