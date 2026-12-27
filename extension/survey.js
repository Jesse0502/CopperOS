// When the survey may come up (broker/src/cloud/survey.ts has the questions, and knows who has
// answered). "Not now" waits a week, and a second "Not now" to the same survey is the last.

export const LATER_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_ASKS = 2;

/** `state` is what `putOff` made, or undefined. Whether enough time has passed to ask the service at all. */
export function mayAsk(state, now) {
  return !state || now - state.at >= LATER_MS;
}

/** Whether this survey, by id, may still be shown. */
export function mayShow(state, id) {
  return !state || state.id !== id || state.times < MAX_ASKS;
}

/** What to remember after "Not now". */
export function putOff(state, id, now) {
  return { id, at: now, times: (state?.id === id ? state.times : 0) + 1 };
}

/** The last day to answer, in words: "January 31". */
export function dayText(day) {
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
}

/** Whether every question has something picked or typed. */
export function complete(questions, answers) {
  return questions.every((q) => answers[q.id]?.picks.length || answers[q.id]?.text.trim());
}
