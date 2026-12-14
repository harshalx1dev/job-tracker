import "server-only";
import {
  and,
  arrayContains,
  count,
  desc,
  eq,
  ilike,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { db } from "@/server/db";
import {
  answers,
  jobs,
  outreachMessages,
  resumes,
  statuses,
} from "@/server/db/schema";
import { applyReadiness } from "@/lib/apply-readiness";
import { getProfile } from "@/server/profile/queries";
import { getBackground } from "@/server/profile/question-queries";
import { getPreferences } from "@/server/profile/preferences";
import { getJob, listApplications, listArchived } from "@/server/jobs/queries";
import { listStatuses } from "@/server/jobs/statuses";

/*
 * Data the Claude connector reads. Every function takes the token owner's
 * userId and filters by it; no tool input can name another user's data.
 */

/** A search term as a LIKE pattern, with the wildcard characters made literal. */
const like = (q: string) => `%${q.replace(/[\\%_]/g, "\\$&")}%`;

export async function readProfile(userId: string) {
  const [{ profile, saved }, background, jobSearchPreferences] =
    await Promise.all([
      getProfile(userId),
      getBackground(userId),
      getPreferences(userId),
    ]);
  return {
    saved,
    profile,
    /** What the user wants from a search: roles, places, pay, what to skip, applications to prepare per run. */
    jobSearchPreferences,
    /** Answers the user gave to "Questions for you", newest first. */
    background,
  };
}

export async function readStatuses(userId: string) {
  return (await listStatuses(userId)).map((s) => ({
    id: s.id,
    name: s.name,
    kind: s.kind,
  }));
}

/** Up to 50 answers, newest first, with the full count so Claude knows when it is seeing only part of them. */
export async function readAnswers(
  userId: string,
  opts: { query?: string; tag?: string; limit?: number } = {},
) {
  const where = and(
    eq(answers.userId, userId),
    opts.query
      ? or(
          ilike(answers.question, like(opts.query)),
          ilike(answers.answer, like(opts.query)),
        )
      : undefined,
    opts.tag ? arrayContains(answers.tags, [opts.tag]) : undefined,
  );
  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        id: answers.id,
        question: answers.question,
        answer: answers.answer,
        tags: answers.tags,
        jobId: answers.jobId,
        wordLimit: answers.wordLimit,
        updatedAt: answers.updatedAt,
      })
      .from(answers)
      .where(where)
      .orderBy(desc(answers.updatedAt))
      .limit(Math.min(opts.limit ?? 50, 50)),
    db.select({ total: count() }).from(answers).where(where),
  ]);
  return {
    total,
    returned: rows.length,
    truncated: total > rows.length,
    answers: rows,
  };
}

/** Up to 50 jobs, newest activity first, with the full count. */
export async function readJobs(
  userId: string,
  opts: { status?: string; query?: string; limit?: number } = {},
) {
  const where = and(
    eq(jobs.userId, userId),
    isNull(jobs.archivedAt),
    opts.status
      ? sql`lower(${statuses.name}) = ${opts.status.toLowerCase()}`
      : undefined,
    opts.query
      ? or(
          ilike(jobs.company, like(opts.query)),
          ilike(jobs.title, like(opts.query)),
        )
      : undefined,
  );
  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        id: jobs.id,
        company: jobs.company,
        title: jobs.title,
        status: statuses.name,
        location: jobs.location,
        workMode: jobs.workMode,
        url: jobs.url,
        source: jobs.source,
        priority: jobs.priority,
        appliedAt: jobs.appliedAt,
        interviewAt: jobs.interviewAt,
        match: jobs.match,
        claudeMatch: jobs.claudeMatch,
        updatedAt: jobs.updatedAt,
      })
      .from(jobs)
      .innerJoin(statuses, eq(statuses.id, jobs.statusId))
      .where(where)
      .orderBy(desc(jobs.updatedAt))
      .limit(Math.min(opts.limit ?? 50, 50)),
    db
      .select({ total: count() })
      .from(jobs)
      .innerJoin(statuses, eq(statuses.id, jobs.statusId))
      .where(where),
  ]);

  // Scores only, no assessments: get_job has the full detail.
  const list = rows.map(({ match, claudeMatch, ...job }) => ({
    ...job,
    trackrScore: match?.score ?? null,
    claudeScore: claudeMatch?.score ?? null,
  }));
  return {
    total,
    returned: list.length,
    truncated: total > list.length,
    jobs: list,
  };
}

/** Jobs the user archived, with their reasons, so searches skip them and any company issues. */
export async function readArchivedJobs(
  userId: string,
  opts: { query?: string; limit?: number } = {},
) {
  const all = await listArchived(userId);
  const q = opts.query?.toLowerCase();
  const matched = q
    ? all.filter(
        (j) =>
          j.company.toLowerCase().includes(q) ||
          j.title.toLowerCase().includes(q),
      )
    : all;
  const rows = matched.slice(0, Math.min(opts.limit ?? 50, 50));
  return {
    total: matched.length,
    returned: rows.length,
    truncated: matched.length > rows.length,
    jobs: rows.map((j) => ({
      id: j.id,
      company: j.company,
      title: j.title,
      url: j.url,
      source: j.source,
      archivedAt: j.archivedAt,
      reason: j.archiveReason,
    })),
  };
}

/**
 * The jobs the user has asked Claude to apply to. A job is only "eligible" when
 * the shared rule in lib/apply-readiness says so (right stage, nothing missing,
 * not already applied); the others come back with the reasons, so Claude can
 * tell the user instead of guessing.
 */
export async function readJobsToApply(userId: string) {
  const rows = await db
    .select({
      id: jobs.id,
      company: jobs.company,
      title: jobs.title,
      url: jobs.url,
      stage: statuses.name,
    })
    .from(jobs)
    .innerJoin(statuses, eq(statuses.id, jobs.statusId))
    .where(
      and(
        eq(jobs.userId, userId),
        isNull(jobs.archivedAt),
        eq(jobs.applyWithAi, true),
      ),
    )
    .orderBy(desc(jobs.updatedAt))
    .limit(50);

  const eligible: unknown[] = [];
  const skipped: unknown[] = [];
  for (const j of rows) {
    const apps = await listApplications(userId, j.id);
    const r = applyReadiness({
      applyWithAi: true,
      stageName: j.stage,
      jobUrl: j.url,
      applications: apps,
    });
    if (!r.eligible) {
      skipped.push({
        jobId: j.id,
        company: j.company,
        title: j.title,
        reasons: r.reasons,
      });
      continue;
    }
    const prepared = apps.find((a) => a.outcome === "prepared"); // newest first
    eligible.push({
      jobId: j.id,
      company: j.company,
      title: j.title,
      applyUrl: prepared?.url ?? j.url,
      preparedApplicationId: prepared?.id ?? null,
      resume: prepared?.resumeTitle ?? null,
      resumeId: prepared?.resumeId ?? null,
      notes: prepared?.notes ?? null,
      answers: prepared?.submitted ?? [],
      /** No answers were prepared: apply only if the form has no questions (one click), otherwise stop. */
      oneClickOnly: r.oneClickOnly,
    });
  }
  return { eligible, skipped };
}

export async function readJob(userId: string, jobId: string) {
  const job = await getJob(userId, jobId);
  if (!job) return null;
  const [linkedResumes, drafts, linkedAnswers, applications] =
    await Promise.all([
      db
        .select({
          id: resumes.id,
          title: resumes.title,
          updatedAt: resumes.updatedAt,
        })
        .from(resumes)
        .where(and(eq(resumes.jobId, jobId), eq(resumes.userId, userId)))
        .orderBy(desc(resumes.updatedAt)),
      db
        .select({
          id: outreachMessages.id,
          channel: outreachMessages.channel,
          tone: outreachMessages.tone,
          recipientName: outreachMessages.recipientName,
          subject: outreachMessages.subject,
          body: outreachMessages.body,
          createdAt: outreachMessages.createdAt,
        })
        .from(outreachMessages)
        .where(
          and(
            eq(outreachMessages.jobId, jobId),
            eq(outreachMessages.userId, userId),
          ),
        )
        .orderBy(desc(outreachMessages.createdAt)),
      db
        .select({
          id: answers.id,
          question: answers.question,
          answer: answers.answer,
          tags: answers.tags,
        })
        .from(answers)
        .where(and(eq(answers.jobId, jobId), eq(answers.userId, userId))),
      listApplications(userId, jobId),
    ]);

  return {
    id: job.id,
    company: job.company,
    title: job.title,
    status: { id: job.status.id, name: job.status.name, kind: job.status.kind },
    location: job.location,
    workMode: job.workMode,
    url: job.url,
    source: job.source,
    priority: job.priority,
    salaryMin: job.salaryMin,
    salaryMax: job.salaryMax,
    currency: job.currency,
    skills: job.skills,
    description: job.description,
    notes: job.notes,
    appliedAt: job.appliedAt,
    interviewAt: job.interviewAt,
    /** True when the user has asked Claude to apply. See list_jobs_to_apply for what is eligible. */
    applyWithAi: job.applyWithAi,
    /** The match Trackr's own AI produced, if any. */
    trackrMatch: job.match,
    /** The assessment Claude saved, if any. */
    claudeMatch: job.claudeMatch,
    contacts: job.contacts.map((c) => ({
      name: c.name,
      role: c.role,
      email: c.email,
      linkedinUrl: c.linkedinUrl,
      notes: c.notes,
    })),
    recentHistory: job.events
      .slice(0, 10)
      .map((e) => ({ type: e.type, at: e.createdAt })),
    resumes: linkedResumes,
    outreachDrafts: drafts,
    answers: linkedAnswers,
    /** Earlier attempts to apply, with everything that was submitted. */
    applications,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

/** The user's resumes (newest first), so Claude can name one to attach. */
export async function readResumes(userId: string) {
  return db
    .select({
      id: resumes.id,
      title: resumes.title,
      jobId: resumes.jobId,
      updatedAt: resumes.updatedAt,
    })
    .from(resumes)
    .where(eq(resumes.userId, userId))
    .orderBy(desc(resumes.updatedAt))
    .limit(50);
}

export async function readResume(userId: string, resumeId: string) {
  const row = await db.query.resumes.findFirst({
    where: and(eq(resumes.id, resumeId), eq(resumes.userId, userId)),
    columns: {
      id: true,
      title: true,
      jobId: true,
      content: true,
      updatedAt: true,
    },
  });
  return row ?? null;
}
