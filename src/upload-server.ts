import { commercialHttpSerializers } from './lib/commercialHttpLogging';
import path from 'path';
import { mountCommercialUpload } from './commercialUpload';
import express from 'express';
import pinoHttp from 'pino-http';
import pino from 'pino';
import { loadConfig } from './config';
import { createPool } from './db/pool';
import { TransferRepo } from './services/transferRepo';
import { TransferGroupRepo } from './services/transferGroupRepo';
import { AuditLogRepo } from './services/auditLogRepo';
import { StorageService } from './services/storageService';
import { createIapAuthMiddleware } from './middleware/iapAuth';
import { createRateLimiter } from './middleware/rateLimit';
import { createUploadRouter } from './routes/uploadRoutes';
import { createTransferGroupRouter } from './routes/transferGroupRoutes';
import { createAuditLogRouter } from './routes/auditLogRoutes';
import { mountStagingIdentityObservation } from './routes/stagingIdentityObservationRoutes';
import { Pool } from 'pg';
import {openPhase6Pool,phase6PrivateEnabled,phase6Merchant,phase6PrivateOrganization,phase6Required,privateSdkPolicy} from './commercialPhase6Runtime';
import {PgSignupCheckoutStore,SignupCheckoutCandidate} from './services/commercialSignupCandidate';
import {PgSubscPayAttemptStore,SubscPayInitialCaptureCandidate} from './services/subscPayCommercialAdapter';
import {makeTransport} from './lib/subscPayCommercialProtocol';
import { privateManagementEnabled, assertPrivateManagementDatabase } from './commercialPhase6PrivateManagement';

async function customerAdminPool(): Promise<Pool|undefined> {
  if (process.env.SECURE_SEND_CUSTOMER_ADMIN_ENABLED !== 'enabled') return undefined;
  const database=process.env.SECURE_SEND_CUSTOMER_ADMIN_DB_NAME, user=process.env.SECURE_SEND_CUSTOMER_ADMIN_DB_USER,
    host=process.env.SECURE_SEND_CUSTOMER_ADMIN_DB_HOST, password=process.env.SECURE_SEND_CUSTOMER_ADMIN_DB_PASSWORD,
    port=Number(process.env.SECURE_SEND_CUSTOMER_ADMIN_DB_PORT??'5432'),max=Number(process.env.SECURE_SEND_CUSTOMER_ADMIN_DB_POOL_MAX??'3');
  if(database!=='secure_send_staging'||user!=='commercial_customer_admin_writer'||!host||!password||port!==5432||!Number.isInteger(max)||max<1||max>3||(!host.startsWith('/cloudsql/')&&!/^[a-zA-Z0-9.-]+$/.test(host)))throw Error('CUSTOMER_ADMIN_DB_CONFIG_INVALID');
  const pool=new Pool({host,port,database,user,password,max,connectionTimeoutMillis:5_000,idleTimeoutMillis:30_000,application_name:'secure-send-customer-admin'});
  const client=await pool.connect();try{await client.query("SET statement_timeout='5s'");const result=await client.query('SELECT current_database() database,current_user role');if(result.rows.length!==1||result.rows[0]?.database!==database||result.rows[0]?.role!==user)throw Error('CUSTOMER_ADMIN_DB_IDENTITY_MISMATCH');}catch(error){client.release();await pool.end();throw error;}client.release();return pool;
}

async function main(): Promise<void> {
  const config = await loadConfig();
  const logger = pino({ level: config.nodeEnv === 'production' ? 'info' : 'debug' });

  if (!config.commercial && config.nodeEnv === 'production' && config.iapAudiences.length === 0) {
    throw new Error('IAP_AUDIENCE is required in production (upload-service must sit behind IAP)');
  }
  if (!config.downloadBaseUrl) {
    throw new Error('DOWNLOAD_BASE_URL is required (used to build the recipient-facing download link)');
  }
  if (!config.scanServiceUrl) {
    throw new Error('SCAN_SERVICE_URL is required (upload-service calls it synchronously after upload)');
  }

  const pool = createPool(config);
  const customerWritePool = config.commercial ? await customerAdminPool() : undefined;
  const managementEnabled = privateManagementEnabled(process.env.SECURE_SEND_CUSTOMER_MANAGEMENT_ENABLED, config, !!customerWritePool);
  if (managementEnabled) await assertPrivateManagementDatabase(pool, customerWritePool!);
  const liveEnabled=phase6PrivateEnabled();
  if(liveEnabled&&(!managementEnabled||!customerWritePool||!config.commercial))throw Error('PHASE6_PRIVATE_MANAGEMENT_REQUIRED');
  const merchant=liveEnabled?phase6Merchant():undefined;
  const sdk=liveEnabled?privateSdkPolicy(phase6Required('SECURE_SEND_PHASE6_SDK_POLICY')):undefined;
  const connector=liveEnabled?await openPhase6Pool('CONNECTOR'):undefined;
  const live=connector&&merchant&&sdk&&customerWritePool?{
    signup:new SignupCheckoutCandidate(new PgSignupCheckoutStore(customerWritePool,merchant),
      new SubscPayInitialCaptureCandidate(new PgSubscPayAttemptStore(connector,merchant),makeTransport(fetch),Date.now,merchant),
      null,Date.now,merchant),sdk,organizationId:phase6PrivateOrganization()
  }:undefined;
  const transferRepo = new TransferRepo(pool);
  const transferGroupRepo = new TransferGroupRepo(pool);
  const auditLogRepo = new AuditLogRepo(pool);
  const storageService = new StorageService(config.storageBucket);

  const app = express();
  // Cloud Run本番ではGoogle Front Endが1ホップ手前でTLS終端しX-Forwarded-Forを付与するため、
  // req.ipが正しいクライアントIPを指すようにtrust proxyを有効化する(IPレート制限で使用)。
  app.set('trust proxy', true);
  app.use(pinoHttp({ logger, ...(config.commercial ? {serializers:commercialHttpSerializers} : {}) }));
  app.use(express.json());

  app.get('/healthz', (_req, res) => res.status(200).send('ok'));

  // Not mounted unless every short-lived Staging observation gate passed at startup.
  mountStagingIdentityObservation(app, config.stagingIdentityObservation);

  if (config.commercial) {
    mountCommercialUpload(app,pool,storageService,auditLogRepo,config,logger,customerWritePool,managementEnabled,undefined,live);
  } else {
  app.use(createIapAuthMiddleware(config.iapAudiences, config.nodeEnv, logger));
  app.use('/api/transfers', createRateLimiter({ windowMs: 60 * 1000, maxRequests: 30 }));
  app.use('/api/transfers', createUploadRouter(transferRepo, auditLogRepo, storageService, config));
  app.use('/api/transfer-groups', createRateLimiter({ windowMs: 60 * 1000, maxRequests: 30 }));
  app.use('/api/transfer-groups', createTransferGroupRouter(transferGroupRepo, auditLogRepo, config));
  app.use('/api/audit-logs', createAuditLogRouter(auditLogRepo));
  }

  if (config.commercial) {
    // Commercial identity gate and UI are separate from the existing internal IAP page.
    const commercialDir=path.join(__dirname, '../public/commercial-upload');
    app.get('/', (_req,res) => {
      res.setHeader('Cache-Control','no-store');
      res.sendFile(path.join(commercialDir,'index.html'));
    });
    app.use('/commercial-assets',express.static(commercialDir,{index:false}));
    app.use('/assets',express.static(path.join(__dirname,'../public/upload/assets'),{index:false}));
    // Do not expose the legacy global-audit page or sender UI in commercial mode.
    app.get(['/index.html','/upload.js','/audit.html','/audit.js'], (_req,res) => res.sendStatus(404));
  } else {
    app.use(express.static(path.join(__dirname, '../public/upload')));
  }

  const server=app.listen(config.port, () => {
    logger.info(`ppap-file-transfer upload-service listening on :${config.port}`);
  });
  if(connector){const close=async()=>{server.close();await Promise.all([pool.end(),customerWritePool?.end(),connector.end()]);};process.once('SIGTERM',()=>void close());process.once('SIGINT',()=>void close());}
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Fatal startup error');
  process.exit(1);
});
