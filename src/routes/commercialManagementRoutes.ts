import { Router } from 'express';
import { z } from 'zod';
import { asyncRoute } from '../lib/asyncRoute';
import { assertCustomerAdmin } from '../domain/tenantAuthorization';
import type { CommercialManagementService } from '../services/commercialManagement';

const pageSchema = z.object({
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict();

export function createCommercialManagementRouter(service: CommercialManagementService): Router {
  const router = Router();
  router.use((req, _res, next) => { try { assertCustomerAdmin(req.sendPrincipal!); next(); } catch (error) { next(error); } });
  router.get('/users', asyncRoute(async (req, res) => {
    const parsed = pageSchema.safeParse(req.query);
    if (!parsed.success) { res.status(400).json({ error: 'INVALID_PAGE' }); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.json(await service.users(req.sendPrincipal!, parsed.data.offset, parsed.data.limit));
  }));
  return router;
}
