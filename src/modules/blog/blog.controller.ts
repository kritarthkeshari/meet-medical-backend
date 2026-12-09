import { NextFunction, Request, Response } from 'express';
import { BlogStatus } from '@prisma/client';
import * as blog from './blog.service';
import { BlogListFilters } from './blog.service';

/** Admin: the posts table, its filters and the counts above it. */
export const listPosts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await blog.listPosts(req.query as unknown as BlogListFilters);
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

export const getPost = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const post = await blog.getPost(req.params.id);
    res.status(200).json({ status: 'success', data: { post } });
  } catch (error) {
    next(error);
  }
};

export const createPost = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // The byline falls back to the site name. The signed-in user's display name
    // is not on the auth token, and fetching it on every create to fill a field
    // the author usually types themselves is not worth the round trip.
    const post = await blog.createPost(req.body, req.user?.id);
    res.status(201).json({ status: 'success', data: { post } });
  } catch (error) {
    next(error);
  }
};

export const updatePost = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const post = await blog.updatePost(req.params.id, req.body, req.user?.id);
    res.status(200).json({ status: 'success', data: { post } });
  } catch (error) {
    next(error);
  }
};

export const setStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const post = await blog.setStatus(req.params.id, req.body.status as BlogStatus);
    res.status(200).json({ status: 'success', data: { post } });
  } catch (error) {
    next(error);
  }
};

export const deletePost = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await blog.deletePost(req.params.id);
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

export const checkSlug = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await blog.isSlugAvailable(
      String(req.query.slug),
      req.query.excludeId ? String(req.query.excludeId) : undefined,
    );
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

// ─── Public ──────────────────────────────────────────────────────────────────

export const listPublicPosts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await blog.listPublicPosts({
      page: req.query.page ? Number(req.query.page) : undefined,
      pageSize: req.query.pageSize ? Number(req.query.pageSize) : undefined,
      category: req.query.category ? String(req.query.category) : undefined,
      tag: req.query.tag ? String(req.query.tag) : undefined,
      search: req.query.search ? String(req.query.search) : undefined,
    });
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

export const getPublicPost = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await blog.getPublicPost(req.params.slug);
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

export const recordView = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // Fire-and-forget: an analytics write must never delay or fail a page view.
    void blog.recordPostView(req.body.slug, req.ip).catch(() => undefined);
    res.status(202).json({ status: 'success' });
  } catch (error) {
    next(error);
  }
};
