const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const source = fs.readFileSync('src/utils/media-reference.ts', 'utf8');
const code = ts.transpileModule(source, {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const sandbox = {exports:{}, URL};
vm.runInNewContext(code,sandbox);
const {resolveMediaReference,DOCNITY_CDN,DOCNITY_S3} = sandbox.exports;
for(const {input,expected} of require('./fixtures/media-urls.json')) {
  test(input,()=>assert.equal(resolveMediaReference(input.trim(),DOCNITY_CDN),expected));
}
test('rollback using legacy base',()=>assert.equal(resolveMediaReference('services/a.jpg',DOCNITY_S3),DOCNITY_S3+'/services/a.jpg'));
test('stabilizeSignedMedia swaps signed public links in JSON and keeps the rest',()=>{
  const signed=DOCNITY_S3+'/services/a.jpg?X-Amz-Signature=abc&X-Amz-Expires=900';
  const priv=DOCNITY_S3+'/prescriptions/a.pdf?X-Amz-Signature=abc';
  sandbox.input=JSON.stringify({image:[signed],logo:{url:priv},name:'x',n:1});
  const value=vm.runInContext('JSON.parse(input)',sandbox);
  const out=sandbox.exports.stabilizeSignedMedia(value,DOCNITY_CDN);
  assert.equal(JSON.stringify(out),JSON.stringify({image:[DOCNITY_CDN+'/services/a.jpg'],logo:{url:priv},name:'x',n:1}));
  assert.equal(sandbox.exports.stabilizeSignedMedia(null,DOCNITY_CDN),null);
});
