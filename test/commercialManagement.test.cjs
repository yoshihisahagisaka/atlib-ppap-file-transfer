'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const {CommercialManagementService}=require('../dist/services/commercialManagement');
const {createCommercialManagementRouter}=require('../dist/routes/commercialManagementRoutes');

const org='11111111-1111-4111-8111-111111111111', user='22222222-2222-4222-8222-222222222222';
const principal=role=>({organization:{id:org,status:'active'},user:{id:user,status:'active'},membership:{organizationId:org,userId:user,role,status:'active',canSend:false},email:'admin@example.invalid'});
async function http(app,run){const server=await new Promise(resolve=>{const value=app.listen(0,'127.0.0.1',()=>resolve(value));});try{return await run(`http://127.0.0.1:${server.address().port}`);}finally{await new Promise(r=>server.close(r));}}

test('customer admin users endpoint is tenant-scoped, paged, no-store and exposes explicit columns only',async()=>{
  const calls=[];const query=async(sql,params)=>{calls.push([sql,params]);return{rows:[
    {user_id:user,user_status:'active',created_at:new Date('2026-12-01T00:00:00Z'),role:'admin',membership_status:'active',can_send:false,emails:['admin@example.invalid']},
    {user_id:'33333333-3333-4333-8333-333333333333',user_status:'active',created_at:new Date('2026-12-02T00:00:00Z'),role:'member',membership_status:'active',can_send:true,emails:['member@example.invalid']},
  ]};};const pool={connect:async()=>({query,release(){}})};
  const app=express();app.use((req,_res,next)=>{req.sendPrincipal=principal('admin');next();});app.use('/api/management',createCommercialManagementRouter(new CommercialManagementService(pool)));
  app.use((err,_req,res,_next)=>res.status(403).json({error:'ACCESS_DENIED'}));
  await http(app,async url=>{
    const response=await fetch(url+'/api/management/users?limit=1&offset=0');
    assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
    const body=await response.json();assert.equal(body.users.length,1);assert.equal(body.nextOffset,1);
    assert.deepEqual(Object.keys(body.users[0]).sort(),['canSend','createdAt','emails','membershipStatus','role','userId','userStatus'].sort());
    assert.deepEqual(body.users[0].emails,['admin@example.invalid']);assert.doesNotMatch(JSON.stringify(body),/subject|issuer|token/i);
  });
  assert.equal(calls.length,1);assert.deepEqual(calls[0][1],[org,user,2,0]);assert.match(calls[0][0],/actor_m\.role='admin'/);
});

test('SQL reauthorization rejects an admin whose membership was revoked after session resolution',async()=>{
  let calls=0;const pool={connect:async()=>({query:async()=>{calls++;return calls===1?{rows:[]}:{rows:[{allowed:false}]};},release(){}})};
  await assert.rejects(new CommercialManagementService(pool).users(principal('admin'),0,50),error=>error?.constructor?.name==='AuthorizationDenied');
});

test('member, invalid paging and attempted organization selector fail without a query',async()=>{
  let queries=0;const service=new CommercialManagementService({connect:async()=>({query:async()=>{queries++;return{rows:[]};},release(){}})});
  for(const [role,path,status] of [['member','/api/management/users',403],['admin','/api/management/users?limit=101',400],['admin','/api/management/users?organizationId=other',400]]){
    const app=express();app.use((req,_res,next)=>{req.sendPrincipal=principal(role);next();});app.use('/api/management',createCommercialManagementRouter(service));app.use((err,_req,res,_next)=>res.status(403).json({error:'ACCESS_DENIED'}));
    await http(app,async url=>assert.equal((await fetch(url+path)).status,status));
  }
  assert.equal(queries,0);
});
