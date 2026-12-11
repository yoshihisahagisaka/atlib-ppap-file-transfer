import express = require('express');
import type { Express,Request,Response,ErrorRequestHandler } from 'express';
import type { UsageSqlPool } from './services/pgCommercialUsageStore';
import { CommercialStaffRepository,CommercialStaffManagementService } from './services/commercialStaffManagement';
import { createCommercialStaffRouter } from './routes/commercialStaffRoutes';

/** Independent, explicitly composed staff candidate. It is not mounted by upload-server. */
export function createCommercialStaffApp(pool:UsageSqlPool,expectedIapAudience:string,expectedOrigin:string):Express{
  const origin=new URL(expectedOrigin);if(origin.protocol!=='https:'||origin.origin!==expectedOrigin||origin.username||origin.password)throw new Error('STAFF_ORIGIN_REQUIRED');
  const app=express();app.disable('x-powered-by');app.use(express.json({limit:'16kb'}));
  app.use('/api/staff',createCommercialStaffRouter(new CommercialStaffRepository(pool),new CommercialStaffManagementService(pool),expectedIapAudience,expectedOrigin));
  app.use((_req:Request,res:Response)=>res.status(404).json({error:'NOT_FOUND'}));
  const errors:ErrorRequestHandler=(_error,_req,res,_next)=>{res.status(500).json({error:'STAFF_REQUEST_FAILED'});};
  app.use(errors);return app;
}
