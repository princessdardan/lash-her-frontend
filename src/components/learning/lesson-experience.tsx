"use client";

import { useEffect, useRef, useState } from "react";
import type {
  LearnerLesson,
  LessonProgress,
  LessonQuizState,
} from "@/lib/learning/types";
import {
  learningErrorText,
  learningRequest,
  LearningRequestError,
} from "@/lib/learning/browser-request";
import {
  createProgressSync,
  type ProgressSyncStatus,
} from "@/lib/learning/progress-sync";
import { AuthorizedVideo } from "./authorized-video";
import { LessonContent } from "./lesson-content";
import { LessonQuiz } from "./lesson-quiz";
import { learningAction, learningSecondaryAction } from "./shared";
import { useLessonDeparture } from "@/components/academy/course-tabs";

export function LessonExperience({
  lesson,
  initialProgress,
  quizState,
  preview = false,
  playbackObservation = false,
  stagingReview = false,
}: {
  lesson: LearnerLesson;
  initialProgress: LessonProgress | null;
  quizState: LessonQuizState;
  preview?: boolean;
  playbackObservation?: boolean;
  stagingReview?: boolean;
}) {
  const lessonApi = stagingReview ? `/staging-review/course/${lesson.id}` : `/api/academy/lessons/${lesson.id}`;
  const progressRead = stagingReview ? `${lessonApi}/progress` : `/api/academy/progress?lessonId=${lesson.id}`;
  const writesEnabled = !preview && !playbackObservation;
  const [progress, setProgress] = useState(initialProgress);
  const [status, setStatus] = useState<ProgressSyncStatus>("ready");
  const [failure, setFailure] = useState<unknown>(null);
  const assessmentPending = useRef(false);
  const flushPositionRef = useRef<((pause?: boolean) => void) | null>(null);
  const beforeDeparture = useLessonDeparture();
  const [sync] = useState(() =>
    createProgressSync({
      initial: initialProgress,
      write: async (body, keepalive) =>
        (
          await learningRequest<{ progress: LessonProgress }>(
            `${lessonApi}/progress`,
            { method: "POST", body, keepalive },
          )
        ).progress,
      latest: async () =>
        (
          await learningRequest<{ progress: LessonProgress[] }>(
            progressRead,
          )
        ).progress[0] ?? null,
      changed: (latest, next, error) => {
        setProgress(latest);
        setStatus(next);
        setFailure(error ?? null);
      },
    }),
  );
  useEffect(() => {
    if (playbackObservation) return;
    if (!preview) void sync.queue({ event: "lesson_started" });
    return () => {
      void sync.flush(true);
    };
  }, [sync, preview, playbackObservation]);
  useEffect(() => {
    if (!beforeDeparture || !writesEnabled) return;
    return beforeDeparture.register(() => {
      flushPositionRef.current?.(true);
      return sync.prepareRefresh();
    });
  }, [beforeDeparture, sync, writesEnabled]);
  const completed = Boolean(progress?.completedAt);
  return (
    <>
      {preview ? (
        <p
          role="status"
          className="mt-6 border border-lh-primary/20 p-4 text-sm"
        >
          Preview lesson. Enroll in the course to save progress and assessments
          to your account.
        </p>
      ) : playbackObservation ? null : (
        <div aria-live="polite" className="mt-6 text-sm text-lh-muted">
          {status === "saving"
            ? "Saving progress…"
            : status === "saved"
              ? completed
                ? "Lesson complete. Progress saved."
                : "Progress saved to your account."
              : completed
                ? "Lesson complete."
                : "Your progress will save to your account."}
        </div>
      )}
      <AuthorizedVideo
        lesson={lesson}
        playbackPath={`${lessonApi}/playback`}
        resume={initialProgress?.resumePositionSeconds ?? 0}
        flushPositionRef={flushPositionRef}
        onPosition={(resume, watched, keepalive) => {
          if (writesEnabled && !assessmentPending.current)
            void sync.queue(
              {
                resumePositionSeconds: resume,
                ...(watched === undefined
                  ? {}
                  : { maxPositionSeconds: watched }),
              },
              keepalive,
            );
        }}
      />
      <LessonContent lesson={lesson} />
      {writesEnabled && status === "error" ? (
        <div role="alert" className="mt-6 border border-lh-primary/20 p-5">
          <p>{learningErrorText(failure)} Progress has not been confirmed.</p>
          {failure instanceof LearningRequestError &&
          failure.code === "sign_in_required" ? (
            <a
              className={`${learningSecondaryAction} mt-3`}
              href={stagingReview ? "/staging-review" : "/sign-in?callbackUrl=%2Facademy"}
            >
              Sign in again
            </a>
          ) : (
            <button
              type="button"
              className={`${learningSecondaryAction} mt-3`}
              onClick={() => {
                void sync.retry();
              }}
            >
              Retry saving progress
            </button>
          )}
        </div>
      ) : null}
      {writesEnabled && status === "conflict" ? (
        <div role="alert" className="mt-6 border border-lh-primary/20 p-5">
          <p>
            Saved progress changed. Reload to use your latest saved
            position before continuing.
          </p>
          <button
            type="button"
            className={`${learningSecondaryAction} mt-3`}
            onClick={() => window.location.reload()}
          >
            Load latest progress
          </button>
        </div>
      ) : null}
      {quizState.kind === "ready" && writesEnabled ? (
        <LessonQuiz
          key={`${quizState.quiz.id}-${quizState.quiz.revision}`}
          quiz={quizState.quiz}
          attemptsPath={stagingReview ? `${lessonApi}/quiz-attempts` : undefined}
          initialAttempts={quizState.attempts}
          onBusy={(busy) => {
            assessmentPending.current = busy;
          }}
          beforeAttempt={() => sync.flush()}
          afterAttempt={() => sync.refresh()}
          beforeRefresh={async () => {
            flushPositionRef.current?.();
            assessmentPending.current = true;
            try {
              return await sync.prepareRefresh();
            } finally {
              assessmentPending.current = false;
            }
          }}
        />
      ) : writesEnabled && quizState.kind === "unavailable" ? (
        <div role="status" className="mt-10 border-t border-lh-primary/20 pt-8">
          <h2 className="font-heading text-3xl">Assessment unavailable</h2>
          <p className="mt-3">
            We could not load this lesson’s assessment. Reload before marking
            this lesson complete.
          </p>
          <button
            type="button"
            className={`${learningSecondaryAction} mt-4`}
            onClick={() => window.location.reload()}
          >
            Reload assessment
          </button>
        </div>
      ) : null}
      {writesEnabled && quizState.kind === "none" ? (
        <div className="mt-10 border-t border-lh-primary/20 pt-8">
          <button
            type="button"
            className={learningAction}
            disabled={
              completed ||
              status === "saving" ||
              status === "error" ||
              status === "conflict"
            }
            onClick={() => {
              void sync.queue({ event: "lesson_completed" });
            }}
          >
            {completed ? "Lesson complete" : "Mark lesson complete"}
          </button>
        </div>
      ) : null}
    </>
  );
}
