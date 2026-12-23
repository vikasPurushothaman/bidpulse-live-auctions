// The background worker: charges winners, ends old offers and sends emails. Runs in its own container.
import { Queue, Worker } from 'bullmq';
import { writeFile } from 'node:fs/promises';
import nodemailer from 'nodemailer';
import { findWork, runJob, type Job } from './automation/jobs.js';
import { config } from './config.js';
import { pool } from './db.js';
import { logger } from './logger.js';
import { stripe } from './payments/provider.js';

const connection = { url: config.REDIS_URL };
const queue = new Queue<Job>('sales', { connection });
const mail = nodemailer.createTransport(config.SMTP_URL);

const worker = new Worker<Job>(
  'sales',
  (job) => runJob(job.data, (to, email) => mail.sendMail({ from: config.MAIL_FROM, to, ...email })),
  { connection, concurrency: 5 },
);
worker.on('completed', ({ data }) => logger.info(data, 'job done'));
worker.on('failed', (job, err) => logger.warn({ ...job?.data, attempt: job?.attemptsMade, problem: err.message }, 'job failed; it will be tried again'));
const onError = (err: Error) => logger.error({ err }, 'queue error');
queue.on('error', onError);
worker.on('error', onError);

/** Moves waiting work from the database to the queue. The same job id is never queued twice at the same time. */
let stopped = false;
let timer: NodeJS.Timeout;
let running: Promise<void> = Promise.resolve();
async function tick(): Promise<void> {
  try {
    const jobs = await findWork();
    await queue.addBulk(
      jobs.map((data) => ({
        name: data.kind,
        data,
        opts: { jobId: `${data.kind}-${data.id}`, attempts: 10, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: true, removeOnFail: true },
      })),
    );
    await writeFile('/tmp/worker-alive', ''); // Docker's health check looks at the age of this file
  } catch (err) {
    logger.error({ err }, 'could not queue work; trying again');
  }
  if (!stopped) timer = setTimeout(() => (running = tick()), 2000);
}
await Promise.all([queue.waitUntilReady(), worker.waitUntilReady()]);
running = tick();
logger.info({ payments: stripe ? 'stripe test mode' : 'pretend' }, 'worker started');

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
    await worker.close(); // finishes the jobs it is doing now
    await Promise.allSettled([queue.close(), pool.end()]);
    process.exit(0);
  });
}
