import {Router,type RequestHandler,type ErrorRequestHandler} from 'express';
import path from 'node:path';
import {z} from 'zod';
import {staffAuthentication} from './commercialStaffRoutes';
import {asyncRoute} from '../lib/asyncRoute';
import type {CommercialOperationsCandidate} from '../services/commercialOperationsCandidate';
const decimal=z.string().regex(/^(0|[1-9][0-9]{0,6})$/).transform(Number);
const page=z.object({offset:decimal.pipe(z.number().int().min(0).max(1000000)).optional().transform(v=>v??0),limit:decimal.pipe(z.number().int().min(1).max(100)).optional().transform(v=>v??50)}).strict();
const month=z.object({month:z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)}).strict();
/** Candidate-only entry. Caller must NOT mount in the existing production runtime. */
export function createCommercialOperationsCandidateRouter(service:CommercialOperationsCandidate,audience:string,verify?:Parameters<typeof staffAuthentication>[1]){
  const router=Router();
  const dir=path.join(__dirname,'../../public/commercial-staff-candidate');
  router.use((_req,res,next)=>{
    res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
      'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"});
    next();
  });
  router.use(staffAuthentication(audience,verify));
  const authorizeUi:RequestHandler=asyncRoute(async(req,_res,next)=>{await service.permissions(req.staffIdentity!);next();});
  // Reuse exact existing CSS; fixed asset allowlist, no directory traversal or external links.
  for(const [url,file] of [['/','operations.html'],['/operations.js','operations.js'],['/operations.css','operations.css'],['/staff.css','staff.css'],['/atlib-logo.webp','atlib-logo.webp'],['/help.html','help.html'],['/help.js','help.js']]) {
    router.get(url!,authorizeUi,(_req,res)=>res.sendFile(path.join(dir,file!)));
  }
  router.get('/api/permissions',asyncRoute(async(req,res)=>res.json({permissions:await service.permissions(req.staffIdentity!)})));
  router.get('/api/dashboard',asyncRoute(async(req,res)=>{
    const q=month.safeParse(req.query);if(!q.success){res.status(400).json({error:'INVALID_REQUEST'});return;}
    res.json(await service.dashboard(req.staffIdentity!,q.data.month));
  }));
  router.get('/api/companies',asyncRoute(async(req,res)=>{
    const q=page.safeParse(req.query);if(!q.success){res.status(400).json({error:'INVALID_REQUEST'});return;}
    res.json(await service.companies(req.staffIdentity!,q.data.offset,q.data.limit));
  }));
  router.get('/api/companies/:id',asyncRoute(async(req,res)=>{
    const id=z.string().uuid().safeParse(req.params.id),q=page.safeParse(req.query);
    if(!id.success||!q.success){res.status(400).json({error:'INVALID_REQUEST'});return;}
    res.json(await service.detail(req.staffIdentity!,id.data,q.data.offset,q.data.limit));
  }));
  router.use((_req,res)=>{res.status(404).json({error:'NOT_FOUND'});});
  const errors:ErrorRequestHandler=(err,_req,res,_next)=>{
    const code=err instanceof Error?err.message:'',sql=(err as {code?:string})?.code;
    if(code==='STAFF_ACCESS_DENIED'||sql==='42501'){res.status(403).json({error:'STAFF_ACCESS_DENIED'});return;}
    if(code.startsWith('INVALID_')||code==='FUTURE_MONTH'||sql==='22023'){res.status(400).json({error:'INVALID_REQUEST'});return;}
    res.status(503).json({error:'PROJECTION_UNAVAILABLE'});
  };
  router.use(errors);return router;
}
