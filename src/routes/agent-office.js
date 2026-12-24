import { Router } from 'express';
import { supabase } from '../db.js';

export const agentOfficeRouter = Router();
const ROLES = new Set(['agent','super_agent','super_super_agent']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Global createRequireApiUser verifies Bearer and sets req.authUser.
// Never accept an agent ID from the browser for impersonation.
agentOfficeRouter.use(async (req,res,next)=>{
  res.set('Cache-Control','private, no-store');
  if(!req.authUser?.id) return res.status(401).json({error:'Authentication required'});
  try {
    const {data,error}=await supabase.from('profiles').select('role').eq('id',req.authUser.id).maybeSingle();
    if(error) throw error;
    if(!ROLES.has(data?.role)) return res.status(403).json({error:'Agent access required'});
    next();
  } catch(e) {
    console.error('[agent-office] access lookup',e.message);
    res.status(503).json({error:'Unable to verify agent access'});
  }
});

agentOfficeRouter.get('/report',async(req,res)=>{
  try {
    const period=req.query.period??'all', member=req.query.memberId??null, page=req.query.page??'0';
    if(!['7','30','90','all'].includes(period) || (member!==null&&(typeof member!=='string'||!UUID.test(member))) ||
      typeof page!=='string'||!/^\d{1,5}$/.test(page)) return res.status(400).json({error:'Invalid report filter'});
    const now=new Date();
    const {data,error}=await supabase.rpc('agent_office_report',{
      p_actor:req.authUser.id,p_from:period==='all'?null:new Date(now.getTime()-Number(period)*86400000).toISOString(),
      p_to:now.toISOString(),p_member:member,p_offset:Number(page)*50,
    });
    if(error) throw error;
    res.json(data);
  }catch(e){
    if(e.code==='42501')return res.status(403).json({error:'Access denied for this report'});
    console.error('[agent-office] report',e.message);
    res.status(500).json({error:'Could not load report'});
  }
});

agentOfficeRouter.get('/links',async(req,res)=>{
  try{
    const page=req.query.page??'0';
    if(typeof page!=='string'||!/^\d{1,5}$/.test(page)) return res.status(400).json({error:'Invalid page'});
    const offset=Number(page)*50;
    const {data,error,count}=await supabase.from('payment_links').select('id,token,title,currency,amount,active,created_at',{count:'exact'})
      .eq('agent_user_id',req.authUser.id).order('created_at',{ascending:false}).order('id',{ascending:false}).range(offset,offset+49);
    if(error)throw error;
    res.json({rows:data,total:count});
  }catch(e){console.error('[agent-office] links',e.message);res.status(500).json({error:'Could not load payment links'});}
});

agentOfficeRouter.patch('/links/:id/deactivate',async(req,res)=>{
  if(!UUID.test(req.params.id))return res.status(400).json({error:'Invalid link'});
  try{
    const {data,error}=await supabase.from('payment_links').update({active:false}).eq('id',req.params.id)
      .eq('agent_user_id',req.authUser.id).select('id').maybeSingle();
    if(error)throw error;
    if(!data)return res.status(404).json({error:'Payment link not found'});
    res.json({ok:true});
  }catch(e){console.error('[agent-office] deactivate',e.message);res.status(500).json({error:'Could not deactivate payment link'});}
});
