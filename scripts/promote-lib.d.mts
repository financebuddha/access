export const SOURCE_OF: Record<string, string>;
export const CHECKS: string[];

export interface PromotionInput {
  pr: {
    state: string;
    isDraft: boolean;
    baseRefName: string;
    headRefName: string;
    headRefOid: string;
    isCrossRepository: boolean;
    reviews: { author: { login: string }; state: string; submittedAt?: string; commit?: { oid: string } }[];
    author: { is_bot: boolean };
  };
  requiredChecks: { context: string; integration_id?: number }[];
  checkRuns: { id: number; name: string; conclusion: string | null; app: { id: number } }[];
  compare: { status: string; behind_by: number };
  unresolvedThreads: number;
  headMessage: string;
  actor: string;
  lastPush: { after: string; actor: string };
  maintainers: string[];
}

export function promotionProblems(input: PromotionInput): string[];
