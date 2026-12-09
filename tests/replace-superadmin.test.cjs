const {test} = require('node:test');
const assert = require('node:assert/strict');
const {replaceSuperadmin, normalizePhone} = require('../scripts/replace-superadmin.cjs');
const details = {name:'New Admin',email:'new@example.test',oldEmail:'old@example.test',password:'StrongPassword123!',phone:''};
function fake(options={}) {
  const actions=[];
  const tx={user:{
    findFirst:async()=>actions.filter(x=>x.type==='lookup').length===0?(actions.push({type:'lookup'}),options.missingOld?null:{id:'old',email:details.oldEmail}):(options.conflict?{id:'existing'}:null),
    create:async(arg)=>{actions.push({type:'create',...arg});if(options.failCreate)throw Error('create failed');return {id:'new',email:details.email};},
    update:async(arg)=>{actions.push({type:'update',...arg});return {id:'old'};},
  },adminActivity:{create:async(arg)=>{actions.push({type:'audit',...arg});}}};
  return {actions,db:{$transaction:async(fn,opts)=>{assert.equal(opts.isolationLevel,'Serializable');return fn(tx);}}};
}
test('creates the replacement before disabling old login and preserves audit history',async()=>{
  const {db,actions}=fake();const result=await replaceSuperadmin(db,details,async()=> 'hash');
  assert.equal(result.created.email,details.email);
  const created=actions.find(x=>x.type==='create');assert.equal(created.data.role,'ADMIN');assert.equal(created.data.status,'ACTIVE');assert.equal(created.data.phone,null);assert.equal(created.data.adminProfile.create.accessLevel,3);
  assert.ok(actions.findIndex(x=>x.type==='create')<actions.findIndex(x=>x.type==='update'));
  assert.deepEqual(actions.find(x=>x.type==='update').data,{status:'INACTIVE'});
  assert.ok(actions.some(x=>x.type==='audit'));
});
test('duplicate credentials or missing old admin never disable a login',async()=>{
 for(const options of [{conflict:true},{missingOld:true},{failCreate:true}]) {
  const {db,actions}=fake(options);await assert.rejects(replaceSuperadmin(db,details,async()=> 'hash'));
  assert.equal(actions.some(x=>x.type==='update'),false);
 }
});
test('rejects same-email replacement and weak passwords before database changes',async()=>{
 const {db,actions}=fake();
 await assert.rejects(replaceSuperadmin(db,{...details,email:details.oldEmail},async()=> 'hash'));
 await assert.rejects(replaceSuperadmin(db,{...details,password:'weak'},async()=> 'hash'));
 assert.deepEqual(actions,[]);
});
test('normalizes optional mobile numbers without generating fake numbers',()=>{
 assert.equal(normalizePhone(''),null);assert.equal(normalizePhone('9876543210'),'+919876543210');
 assert.throws(()=>normalizePhone('123'));
});
