import crypto from 'node:crypto';
import type { KeepSiteResult } from './site-keeper.js';

export type KeepSiteJobState = 'queued' | 'running' | 'succeeded' | 'failed';
export type KeepSiteJobStage = 'queued' | 'packaging' | 'uploading' | 'recording' | 'done' | 'failed';

export interface KeepSiteJob {
  jobId: string;
  slug: string;
  placeId: string;
  state: KeepSiteJobState;
  stage: KeepSiteJobStage;
  message: string;
  createdAt: string;
  updatedAt: string;
  result?: KeepSiteResult;
  error?: string;
  lastStage?: KeepSiteJobStage;
}

export interface KeepSiteJobStoreOptions {
  maxCompletedJobs?: number;
  jobTtlMs?: number;
}

export class KeepSiteJobStore {
  private jobs = new Map<string, KeepSiteJob>();
  private readonly maxCompletedJobs: number;
  private readonly jobTtlMs: number;

  constructor({ maxCompletedJobs = 50, jobTtlMs = 3600000 }: KeepSiteJobStoreOptions = {}) {
    this.maxCompletedJobs = maxCompletedJobs;
    this.jobTtlMs = jobTtlMs;
  }

  private evictJobs(): void {
    const now = Date.now();
    const completedJobIds: string[] = [];

    for (const [jobId, job] of this.jobs.entries()) {
      const isCompleted = job.state === 'succeeded' || job.state === 'failed';
      if (!isCompleted) continue;

      const updatedTime = new Date(job.updatedAt).getTime();
      if (now - updatedTime > this.jobTtlMs) {
        this.jobs.delete(jobId);
      } else {
        completedJobIds.push(jobId);
      }
    }

    if (completedJobIds.length <= this.maxCompletedJobs) return;

    completedJobIds.sort((a, b) => {
      const timeA = new Date(this.jobs.get(a)!.updatedAt).getTime();
      const timeB = new Date(this.jobs.get(b)!.updatedAt).getTime();
      return timeA - timeB;
    });

    for (const jobId of completedJobIds.slice(0, completedJobIds.length - this.maxCompletedJobs)) {
      this.jobs.delete(jobId);
    }
  }

  create({ slug, placeId }: { slug: string; placeId: string }): KeepSiteJob {
    this.evictJobs();
    const now = new Date().toISOString();
    const job: KeepSiteJob = {
      jobId: crypto.randomUUID(),
      slug,
      placeId,
      state: 'queued',
      stage: 'queued',
      message: 'Keep site queued',
      createdAt: now,
      updatedAt: now
    };
    this.jobs.set(job.jobId, job);
    return job;
  }

  update(jobId: string, patch: Partial<Pick<KeepSiteJob, 'state' | 'stage' | 'message' | 'result' | 'error' | 'lastStage'>>): KeepSiteJob | null {
    this.evictJobs();
    const existing = this.jobs.get(jobId);
    if (!existing) return null;

    let lastStage = patch.lastStage || existing.lastStage;
    if (patch.stage && patch.stage !== 'failed' && patch.stage !== 'queued') {
      lastStage = patch.stage;
    }

    const updated: KeepSiteJob = {
      ...existing,
      ...patch,
      lastStage,
      updatedAt: new Date().toISOString()
    };
    this.jobs.set(jobId, updated);
    return updated;
  }

  get(jobId: string): KeepSiteJob | null {
    this.evictJobs();
    return this.jobs.get(jobId) || null;
  }
}
