export interface Criterion {
  id: string;
  text: string;
}

export interface CriteriaProfile {
  id: string;
  version: string;
  criteria: Criterion[];
}

const profiles: Record<string, CriteriaProfile> = {
  code_review: {
    id: "code_review",
    version: "weft-code-review-v1",
    criteria: [
      { id: "correctness", text: "核对变更是否满足需求，并检查边界条件和错误处理。" },
      { id: "regression", text: "识别有 diff 证据支持的行为回归及其影响。" },
    ],
  },
  security_review: {
    id: "security_review",
    version: "weft-security-review-v1",
    criteria: [
      { id: "SEC.INPUT_VALIDATION", text: "校验外部输入，拒绝路径穿越、注入与越界访问。" },
      { id: "SEC.SECRETS", text: "检查凭据、令牌或敏感数据是否被硬编码、记录或泄露。" },
      { id: "SEC.AUTHZ", text: "检查认证与授权边界是否被变更绕过或放宽。" },
    ],
  },
};

export function criteriaProfile(id: string): CriteriaProfile {
  const profile = profiles[id];
  if (!profile) throw new Error(`Unknown review profile: ${id}`);
  return profile;
}

export function allProfiles(): CriteriaProfile[] {
  return Object.values(profiles);
}

export function listProfiles() {
  return Object.values(profiles).map(({ id, version, criteria }) => ({
    id,
    version,
    criteria: criteria.map(({ id: criterionId }) => criterionId),
  }));
}
