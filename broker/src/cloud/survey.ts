// The survey the panel shows after a task finishes: what people use CopperOS for, how often, and
// what they would miss. Answering enters them in a draw for a month of Ingot.
//
// The questions live here, not in the extension, so they can change with a deploy and no store
// review: the panel draws whatever it is sent. SURVEY_CLOSES (surveyCloses in infra/cdk.json) is the
// last day to answer; unset, nobody is asked. Changing SURVEY.id starts a new survey, which people
// who answered the last one are asked too.
//
// Answers sit on the account's own item, so there is one entry per account and deleting the account
// deletes them, and they are sealed like everything else a person writes (sealing.ts). Each set is
// also emailed to FEEDBACK_TO as it comes in; that copy is outside the account. Read them all, and
// draw the winner, with `npm run admin -- survey` and `survey-draw`.

import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { sealJson, unseal } from "../store/sealing.js";
import { sendMail } from "./mail.js";

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const accounts = (): string => {
  const name = process.env.ACCOUNTS_TABLE;
  if (!name) throw new Error("ACCOUNTS_TABLE is not set");
  return name;
};

/** `many` and `one` pick from `options`; `other` adds a box for an answer that is not listed. */
export type Question = {
  id: string;
  question: string;
  kind: "many" | "one" | "text";
  options?: string[];
  other?: boolean;
  placeholder?: string;
};

export const SURVEY: { id: string; title: string; prize: string; questions: Question[] } = {
  id: "how-you-use-it-1",
  title: "Win a free month of Ingot",
  prize: "Answer three quick questions and you're in the draw for a free month of the Ingot plan.",
  questions: [
    {
      id: "work",
      question: "What kind of work do you use CopperOS for?",
      kind: "many",
      options: [
        "Job applications",
        "Research",
        "Forms and data entry",
        "Spreadsheets",
        "Sales and outreach",
        "Social media",
        "Email and admin",
        "Shopping and bookings",
        "Testing websites",
      ],
      other: true,
    },
    {
      id: "often",
      question: "How often do you use CopperOS?",
      kind: "one",
      options: ["Every day", "A few times a week", "About once a week", "A few times a month", "I just started"],
    },
    {
      id: "miss",
      question: "What would you miss the most if CopperOS didn't exist tomorrow?",
      kind: "text",
      placeholder: "The one thing you'd miss",
    },
  ],
};

const OTHER_CAP = 200;
const TEXT_CAP = 1000;

/** One question's answer: what was picked, and what was typed. */
export type Answer = { picks: string[]; text: string };
export type Answers = Record<string, Answer>;

/** Something wrong with the answers, in words for the person who sent them. */
export class SurveyError extends Error {}

/** The last day to answer (YYYY-MM-DD), or null when no survey is running. */
export function closesOn(now = Date.now()): string | null {
  const day = process.env.SURVEY_CLOSES ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  // The day has ended everywhere 36 hours after it starts in UTC.
  const end = Date.parse(`${day}T00:00:00Z`) + 36 * 60 * 60 * 1000;
  return now < end ? day : null;
}

/** The answers as stored: only listed options, trimmed text, and every question answered. */
export function cleanAnswers(raw: unknown): Answers {
  const given = (raw && typeof raw === "object" ? raw : {}) as Record<string, { picks?: unknown; text?: unknown } | undefined>;
  const out: Answers = {};
  for (const q of SURVEY.questions) {
    const a = given[q.id];
    const sent = Array.isArray(a?.picks) ? a.picks : [];
    const picks = (q.options ?? []).filter((o) => sent.includes(o)).slice(0, q.kind === "one" ? 1 : undefined);
    const takesText = q.kind === "text" || q.other === true;
    const text = takesText && typeof a?.text === "string" ? a.text.trim().slice(0, q.kind === "text" ? TEXT_CAP : OTHER_CAP) : "";
    if (!picks.length && !text) throw new SurveyError("Answer every question to enter the draw.");
    out[q.id] = { picks, text };
  }
  return out;
}

/** The survey to show this person, or null: none is running, or they have answered it. */
export async function surveyFor(userId: string): Promise<(typeof SURVEY & { closes: string }) | null> {
  const closes = closesOn();
  if (!closes) return null;
  const res = await db.send(
    new GetCommand({
      TableName: accounts(),
      Key: { userId },
      ProjectionExpression: "#s",
      ExpressionAttributeNames: { "#s": "surveyId" },
    }),
  );
  return res.Item?.surveyId === SURVEY.id ? null : { ...SURVEY, closes };
}

/** Saves the answers, once per account. Returns them, or null when there were some already: the first stay. */
export async function saveSurvey(userId: string, surveyId: unknown, raw: unknown): Promise<Answers | null> {
  if (!closesOn() || surveyId !== SURVEY.id) throw new SurveyError("This survey has closed. Thanks for wanting to answer it.");
  const answers = cleanAnswers(raw);
  const sealed = await sealJson(answers, userId, `survey:${SURVEY.id}`);
  try {
    await db.send(
      new UpdateCommand({
        TableName: accounts(),
        Key: { userId },
        UpdateExpression: "SET #s = :id, #a = :answers, #t = :now",
        ConditionExpression: "attribute_not_exists(#s) OR #s <> :id",
        ExpressionAttributeNames: { "#s": "surveyId", "#a": "surveyAnswers", "#t": "surveyAt" },
        ExpressionAttributeValues: { ":id": SURVEY.id, ":answers": sealed, ":now": Date.now() },
      }),
    );
    return answers;
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) return null;
    throw err;
  }
}

/** One person's answers, emailed to the team. A reply goes to the person. */
export async function emailSurvey(answers: Answers, from: string | null): Promise<void> {
  const to = process.env.FEEDBACK_TO;
  if (!to) throw new Error("FEEDBACK_TO is not set");
  const stage = process.env.STAGE ?? "prod";
  const lines = SURVEY.questions.map((q) => {
    const a = answers[q.id];
    return `${q.question}\n${[...a.picks, ...(a.text ? [a.text] : [])].join(", ")}`;
  });
  await sendMail({
    to,
    subject: `${stage === "prod" ? "" : `[${stage}] `}Survey answer from ${from ?? "a CopperOS user"}`,
    text: `${lines.join("\n\n")}\n\n— \nFrom: ${from ?? "no email found"}\nSent ${new Date().toISOString()}`,
    ...(from ? { replyTo: from } : {}),
  });
}

export type Response = { userId: string; at: number; answers: Answers };

/** Everyone's answers to the current survey, oldest first. For the admin tool. */
export async function listResponses(): Promise<Response[]> {
  const out: Response[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const res = await db.send(
      new ScanCommand({
        TableName: accounts(),
        FilterExpression: "#s = :id",
        ProjectionExpression: "userId, #a, #t",
        ExpressionAttributeNames: { "#s": "surveyId", "#a": "surveyAnswers", "#t": "surveyAt" },
        ExpressionAttributeValues: { ":id": SURVEY.id },
        ExclusiveStartKey: start,
      }),
    );
    for (const i of res.Items ?? []) {
      const answers = JSON.parse(await unseal(i.surveyAnswers, i.userId, `survey:${SURVEY.id}`)) as Answers;
      out.push({ userId: i.userId, at: i.surveyAt, answers });
    }
    start = res.LastEvaluatedKey;
  } while (start);
  return out.sort((a, b) => a.at - b.at);
}
