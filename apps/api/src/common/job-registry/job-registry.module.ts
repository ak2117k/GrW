import { Global, Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { JOB_TRIGGERS } from '../../modules/ops-manager/domain/ops.types';
import { CronLeaseModule } from '../cron-lease/cron-lease.module';
import { CronRecorderService } from './cron-recorder.service';
import { JobRunRepository } from './job-run.repository';
import { JobRunnerService } from './job-runner.service';

/**
 * Global because Plan 2 routes ~12 jobs across ~10 feature modules through
 * `JobRunnerService`, and a per-module import list is one more place for a job
 * to be quietly left out.
 *
 * `CronRecorderService` (ops manager, 2026-11-29) records every other `@Cron` /
 * `@Interval` in job_runs and is the `JOB_TRIGGERS` implementation.
 */
@Global()
@Module({
  imports: [CronLeaseModule, DiscoveryModule],
  providers: [
    JobRunRepository,
    JobRunnerService,
    CronRecorderService,
    { provide: JOB_TRIGGERS, useExisting: CronRecorderService },
  ],
  exports: [JobRunRepository, JobRunnerService, CronRecorderService, JOB_TRIGGERS],
})
export class JobRegistryModule {}
