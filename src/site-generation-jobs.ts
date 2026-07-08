import crypto from 'node:crypto';
import type { SiteGenerationStage } from './brand-client.js';
import type { ManifestSiteEntry } from './site-generator.js';
import { DataStore } from './data-store.js';

export type SiteGenerationJobState = 'queued' | 'running' | 'succeeded' | 'failed';

export interface SiteGenerationJob {
  jobId: string;
  searchId: string;
  placeId: string;
  state: SiteGenerationJobState;
  stage: SiteGenerationStage | 'queued' | 'failed';
  message: string;
  createdAt: string;
  updatedAt: string;
  result?: { site: ManifestSiteEntry; url: string };
  error?: string;
  lastStage?: SiteGenerationStage | 'queued' | 'failed';
}

export interface SiteGenerationJobStoreOptions {
  maxCompletedJobs?: number;
  jobTtlMs?: number;
  maxActiveJobs?: number;
  dataStore?: DataStore;
}

export function getDefaultMaxActiveJobs(env: NodeJS.ProcessEnv = process.env): number {
  const mode = env.SITE_GENERATION_MODE;
  const isReferenceMode = mode === 'reference' || mode === 'reference-template';
  const isOfflineLlmFixtureMode = Boolean(env.LLM_FIXTURE);
  if (isReferenceMode || isOfflineLlmFixtureMode) {
    return 5;
  }
  return 2;
}

export class SiteGenerationJobStore {
  private jobs = new Map<string, SiteGenerationJob>();
  private readonly maxCompletedJobs: number;
  private readonly jobTtlMs: number;
  private readonly maxActiveJobs: number;
  private readonly dataStore?: DataStore;

  constructor({
    maxCompletedJobs = 50,
    jobTtlMs = 3600000,
    maxActiveJobs,
    dataStore
  }: SiteGenerationJobStoreOptions = {}) {
    this.maxCompletedJobs = maxCompletedJobs;
    this.jobTtlMs = jobTtlMs;
    this.maxActiveJobs = maxActiveJobs !== undefined ? maxActiveJobs : getDefaultMaxActiveJobs(process.env);
    this.dataStore = dataStore;
  }

  private evictJobs(): void {
    if (this.dataStore && this.dataStore.isSqliteEnabled) {
      const now = Date.now();
      const allJobs = this.dataStore.getJobs();
      const completedJobIds: string[] = [];

      for (const job of allJobs) {
        const isCompleted = job.state === 'succeeded' || job.state === 'failed';
        if (isCompleted) {
          const updatedTime = new Date(job.updatedAt).getTime();
          if (now - updatedTime > this.jobTtlMs) {
            this.dataStore.deleteJob(job.jobId);
          } else {
            completedJobIds.push(job.jobId);
          }
        }
      }

      if (completedJobIds.length > this.maxCompletedJobs) {
        const jobsToSort = completedJobIds
          .map(id => allJobs.find(j => j.jobId === id))
          .filter((j): j is SiteGenerationJob => !!j);
        
        jobsToSort.sort((a, b) => {
          return new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime();
        });

        const toEvictCount = completedJobIds.length - this.maxCompletedJobs;
        for (let i = 0; i < toEvictCount; i++) {
          this.dataStore.deleteJob(jobsToSort[i].jobId);
        }
      }
      return;
    }

    const now = Date.now();
    const completedJobIds: string[] = [];

    for (const [jobId, job] of this.jobs.entries()) {
      const isCompleted = job.state === 'succeeded' || job.state === 'failed';
      if (isCompleted) {
        const updatedTime = new Date(job.updatedAt).getTime();
        if (now - updatedTime > this.jobTtlMs) {
          this.jobs.delete(jobId);
        } else {
          completedJobIds.push(jobId);
        }
      }
    }

    if (completedJobIds.length > this.maxCompletedJobs) {
      completedJobIds.sort((a, b) => {
        const timeA = new Date(this.jobs.get(a)!.updatedAt).getTime();
        const timeB = new Date(this.jobs.get(b)!.updatedAt).getTime();
        return timeA - timeB;
      });

      const toEvictCount = completedJobIds.length - this.maxCompletedJobs;
      for (let i = 0; i < toEvictCount; i++) {
        this.jobs.delete(completedJobIds[i]);
      }
    }
  }

  private activeJobCount(): number {
    if (this.dataStore && this.dataStore.isSqliteEnabled) {
      const allJobs = this.dataStore.getJobs();
      let count = 0;
      for (const job of allJobs) {
        if (job.state === 'queued' || job.state === 'running') {
          count++;
        }
      }
      return count;
    }

    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.state === 'queued' || job.state === 'running') {
        count++;
      }
    }
    return count;
  }

  create({ searchId, placeId }: { searchId: string; placeId: string }): SiteGenerationJob {
    const action = () => {
      this.evictJobs();
      if (this.activeJobCount() >= this.maxActiveJobs) {
        throw new Error(`Site generation queue is full; retry when fewer than ${this.maxActiveJobs} jobs are active`);
      }
      const now = new Date().toISOString();
      const job: SiteGenerationJob = {
        jobId: crypto.randomUUID(),
        searchId,
        placeId,
        state: 'queued',
        stage: 'queued',
        message: 'Site generation queued',
        createdAt: now,
        updatedAt: now
      };
      if (this.dataStore && this.dataStore.isSqliteEnabled) {
        this.dataStore.saveJob(job);
      } else {
        this.jobs.set(job.jobId, job);
      }
      return job;
    };

    if (this.dataStore && this.dataStore.isSqliteEnabled) {
      return this.dataStore.executeTransaction(action);
    } else {
      return action();
    }
  }

  update(jobId: string, patch: Partial<Pick<SiteGenerationJob, 'state' | 'stage' | 'message' | 'result' | 'error' | 'lastStage'>>): SiteGenerationJob | null {
    const action = () => {
      this.evictJobs();
      const existing = this.dataStore && this.dataStore.isSqliteEnabled
        ? this.dataStore.getJob(jobId)
        : this.jobs.get(jobId);
      
      if (!existing) {
        return null;
      }
      let lastStage = patch.lastStage || existing.lastStage;
      if (patch.stage && patch.stage !== 'failed' && patch.stage !== 'queued') {
        lastStage = patch.stage;
      }
      const updated: SiteGenerationJob = {
        ...existing,
        ...patch,
        lastStage,
        updatedAt: new Date().toISOString()
      };
      if (this.dataStore && this.dataStore.isSqliteEnabled) {
        this.dataStore.saveJob(updated);
      } else {
        this.jobs.set(jobId, updated);
      }
      return updated;
    };

    if (this.dataStore && this.dataStore.isSqliteEnabled) {
      return this.dataStore.executeTransaction(action);
    } else {
      return action();
    }
  }

  get(jobId: string): SiteGenerationJob | null {
    this.evictJobs();
    if (this.dataStore && this.dataStore.isSqliteEnabled) {
      return this.dataStore.getJob(jobId);
    }
    return this.jobs.get(jobId) || null;
  }
}
