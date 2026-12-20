import type {Express} from 'express';
import {createRateLimiter} from './middleware/rateLimit';
import {createCommercialReceiptCandidateRouter} from './routes/commercialReceiptCandidateRoutes';
import type {CommercialCustomerReceiptCandidate} from './services/commercialReceiptCandidate';
/** Phase 6 explicit opt-in only. No automatic mount or config change here.
 * Caller places this after commercialSession and before the API fallback. */
export function mountCommercialReceiptAdmin(app:Express,service:CommercialCustomerReceiptCandidate,origin:string){
 app.use('/api/customer-receipts',createRateLimiter({windowMs:60000,maxRequests:30}),createCommercialReceiptCandidateRouter(service,origin));
}
