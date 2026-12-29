import { Router } from 'express';
import { createClient } from '@supabase/supabase-js';
import { supabase } from '../db.js';
import { createEmailMfaService } from '../lib/email-mfa.js';

// Isolated client: never replace the backend service-role client or the password session.
const service = createEmailMfaService({
  db:supabase,
  newOtpClient:() => createClient(process.env.SUPABASE_URL,process.env.SUPABASE_ANON_KEY,{
    auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}
  })
});
export const emailMfaRouter = Router();
for (const action of ['start','verify']) {
  emailMfaRouter.post('/'+action,async(req,res)=>{
    res.set('Cache-Control','private, no-store');
    try {
      const result = action === 'start'
        ? await service.start(req.authUser,req.authToken,req.body?.trustedToken)
        : await service.verify(req.authUser,req.authToken,req.body?.code,req.body?.remember);
      return res.status(result.status).json(result.body);
    } catch {
      return res.status(503).json({error:'Email verification service unavailable. Please try again.'});
    }
  });
}
