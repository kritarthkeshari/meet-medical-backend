import express from 'express';
import request from 'supertest';
const mockSend=jest.fn();
jest.mock('@aws-sdk/client-s3',()=>({S3Client:jest.fn(()=>({send:mockSend})),PutObjectCommand:jest.fn((data)=>data),GetObjectCommand:jest.fn(),DeleteObjectsCommand:jest.fn()}));
jest.mock('@aws-sdk/s3-request-presigner',()=>({getSignedUrl:jest.fn()}));
jest.mock('uuid',()=>({v4:()=> 'test-upload'}));
jest.mock('../../src/utils/logger',()=>({__esModule:true,logAudit:jest.fn(),default:{info:jest.fn(),warn:jest.fn(),error:jest.fn()}}));
jest.mock('../../src/modules/admin-notifications/admin-notifications.hooks',()=>({onSystemError:jest.fn()}));
jest.mock('../../src/config',()=>({__esModule:true,default:{NODE_ENV:'test'}}));
import { upload, MAX_UPLOAD_BYTES } from '../../src/middleware/upload.middleware';
import errorHandler from '../../src/middleware/error.middleware';
import { UploadsController } from '../../src/modules/uploads/uploads.controller';
const app=express();app.post('/upload',upload.single('file'),UploadsController.uploadDocument);app.use(errorHandler);
beforeEach(()=>{mockSend.mockReset().mockResolvedValue({});process.env.AWS_S3_BUCKET='test-bucket';process.env.AWS_ACCESS_KEY_ID='test-key';process.env.AWS_SECRET_ACCESS_KEY='test-secret';});
test.each([1,1024*1024,MAX_UPLOAD_BYTES])('valid multipart file of %s bytes uploads',async size=>{
  const bytes=Buffer.alloc(size,0);if(size>5)bytes.write('%PDF-');
  const response=await request(app).post('/upload').attach('file',bytes,{filename:'document.pdf',contentType:'application/pdf'});
  expect(response.status).toBe(201);expect(response.body.data.fileUrl).toContain('uploads/view');
});
test('over limit returns structured 413 with real cap',async()=>{
  const response=await request(app).post('/upload').attach('file',Buffer.alloc(MAX_UPLOAD_BYTES+1),{filename:'large.pdf',contentType:'application/pdf'});
  expect(response.status).toBe(413);expect(response.body.errors).toMatchObject({code:'FILE_TOO_LARGE',maxBytes:MAX_UPLOAD_BYTES});expect(response.body.message).toContain('10 MB');expect(mockSend).not.toHaveBeenCalled();
});
test('unsupported documents return useful 400',async()=>{
  const response=await request(app).post('/upload').attach('file',Buffer.from('document'),{filename:'file.docx',contentType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'});
  expect(response.status).toBe(400);expect(response.body.message).toContain('Allowed');
});
test('generic binary PDF from mobile picker is accepted',async()=>{
  expect((await request(app).post('/upload').attach('file',Buffer.from('%PDF-1.7'),{filename:'scan.pdf',contentType:'application/octet-stream'})).status).toBe(201);
});
test('empty and missing file do not reach storage',async()=>{
  for(const req of [request(app).post('/upload'),request(app).post('/upload').attach('file',Buffer.alloc(0),{filename:'empty.pdf',contentType:'application/pdf'})]){
    const response=await req;expect(response.status).toBe(400);expect(response.body.message).toMatch(/empty|No file/);
  }
  expect(mockSend).not.toHaveBeenCalled();
});
test('wrong multipart field returns 400',async()=>{
  const response=await request(app).post('/upload').attach('image',Buffer.from('image'),{filename:'photo.jpg',contentType:'image/jpeg'});
  expect(response.status).toBe(400);expect(response.body.message).toContain('file');
});
test.each([['AccessDenied',503,'temporarily unavailable'],['TimeoutError',504,'too long']])('storage %s returns meaningful %s',async(name,status,message)=>{
  mockSend.mockRejectedValue(Object.assign(new Error('storage problem'),{name}));
  const response=await request(app).post('/upload').attach('file',Buffer.from('%PDF-1.7'),{filename:'small.pdf',contentType:'application/pdf'});
  expect(response.status).toBe(status);expect(response.body.message).toContain(message);expect(response.body.message).not.toContain('storage problem');
});
