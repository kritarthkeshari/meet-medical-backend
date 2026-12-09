import { Router } from 'express';
import * as controller from './blog.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import {
  createPostSchema,
  listPostsSchema,
  postIdSchema,
  publicListSchema,
  recordViewSchema,
  setStatusSchema,
  slugCheckSchema,
  updatePostSchema,
} from './blog.schema';

const router = Router();

// ─── Public ──────────────────────────────────────────────────────────────────
//
// Unauthenticated on purpose: these are what the website calls while
// server-rendering, and a crawler has no session. They expose published posts
// only — see listPublicPosts and getPublicPost.

router.get('/public/posts', validate(publicListSchema), controller.listPublicPosts);
router.post('/public/view', validate(recordViewSchema), controller.recordView);
router.get('/public/posts/:slug', controller.getPublicPost);

// ─── Admin ───────────────────────────────────────────────────────────────────

router.use(authenticate, restrictTo('ADMIN'));

router.get('/posts', validate(listPostsSchema), controller.listPosts);
router.post('/posts', validate(createPostSchema), controller.createPost);

// Before /posts/:id, or "slug-check" would be read as an id.
router.get('/posts/slug-check', validate(slugCheckSchema), controller.checkSlug);

router.get('/posts/:id', validate(postIdSchema), controller.getPost);
router.patch('/posts/:id', validate(updatePostSchema), controller.updatePost);
router.delete('/posts/:id', validate(postIdSchema), controller.deletePost);
router.post('/posts/:id/status', validate(setStatusSchema), controller.setStatus);

export default router;
