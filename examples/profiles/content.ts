import { HttpError } from "../../src/types.ts";

export type ProfileLink = { label: string; url: string };
export type ProfileProject = {
  title: string;
  description?: string;
  url?: string;
  imageUrl?: string;
  tags?: string[];
};
export type ProfileExperience = {
  role: string;
  organization?: string;
  period?: string;
  description?: string;
};
export type ProfileContent = {
  name: string;
  headline?: string;
  location?: string;
  availability?: string;
  bio?: string;
  avatarUrl?: string;
  email?: string;
  skills?: string[];
  experience?: ProfileExperience[];
  projects: ProfileProject[];
  links: ProfileLink[];
};
export type ProfileEntry = {
  id: string;
  name: string;
  headline?: string;
  sample: boolean;
  status: "draft" | "published" | "updated";
  updatedAt: string | null;
};
export type ProfileDetail = ProfileEntry & {
  draft: ProfileContent;
  revision: number;
  published: ProfileContent | null;
  publishedRevision: number | null;
};
export const sampleId = "sample";
export const sampleAvatarPath = "/profiles/sample/portrait.jpg";
export const sampleProfile: ProfileContent = {
  name: "林知夏",
  headline: "独立产品设计师",
  location: "中国 · 上海",
  availability: "可洽谈合作",
  avatarUrl: sampleAvatarPath,
  bio: "我设计让复杂信息更容易读懂的数字体验，尤其关注内容产品和公共信息。工作之外，我喜欢收集城市里的路牌、旧书和日常界面，再把这些观察做成小工具。",
  skills: ["产品设计", "信息架构", "交互原型", "设计系统", "无障碍设计"],
  projects: [
    { title: "城市漫游手记", description: "按街区整理的步行路线和观察笔记，记录那些值得慢下来看的街角。", tags: ["个人项目", "移动端"] },
    { title: "留白阅读", description: "一套面向长文阅读的界面实验，关注字号、行距和阅读进度带来的节奏感。", tags: ["交互原型", "内容体验"] },
  ],
  experience: [
    { role: "独立产品设计师", period: "2024 年至今", description: "与小型团队合作，把内容与工具类产品从概念推进到可用版本。" },
    { role: "体验设计师", organization: "纸飞机设计工作室", period: "2021–2024", description: "负责阅读和知识管理产品的信息架构，以及组件系统维护。" },
  ],
  email: "zhixia@example.com",
  links: [{ label: "了解无障碍设计", url: "https://www.w3.org/WAI/fundamentals/accessibility-intro/" }],
};

const string = (maxLength: number) => ({ type: "string", maxLength });
const url = { ...string(500), description: "来自用户的绝对 HTTP 或 HTTPS 链接" };
const tags = (maxItems: number) => ({ type: "array", maxItems, items: string(36) });

export const profileSchema = {
  type: "object",
  properties: {
    name: string(60),
    headline: string(120),
    location: string(80),
    availability: string(80),
    bio: string(1000),
    avatarUrl: { ...url, description: "头像图片的 HTTP 或 HTTPS 链接，也可沿用展示页示例的内置头像" },
    email: { ...string(160), format: "email" },
    skills: tags(10),
    experience: {
      type: "array", maxItems: 6, items: {
        type: "object",
        properties: { role: string(100), organization: string(100), period: string(60), description: string(400) },
        required: ["role"], additionalProperties: false,
      },
    },
    projects: {
      type: "array", maxItems: 6, items: {
        type: "object",
        properties: { title: string(80), description: string(400), url, imageUrl: url, tags: tags(5) },
        required: ["title"], additionalProperties: false,
      },
    },
    links: {
      type: "array", maxItems: 6, items: {
        type: "object", properties: { label: string(60), url },
        required: ["label", "url"], additionalProperties: false,
      },
    },
  },
  required: ["name"],
  additionalProperties: false,
};

function object(value: unknown, fields: readonly string[], label: string) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some((key) => !fields.includes(key)))
    throw new HttpError(400, `${label}格式不正确`);
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, limit: number, required = true) {
  if (!required && (value == null || (typeof value === "string" && !value.trim()))) return undefined;
  if (typeof value !== "string" || value.length > limit || !value.trim())
    throw new HttpError(400, `${label}须为 1–${limit} 字的文本`);
  return value.trim();
}

function webUrl(value: unknown, label: string, required = false) {
  const input = text(value, label, 500, required);
  if (input === undefined) return undefined;
  const parsed = URL.parse(input);
  if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password)
    throw new HttpError(400, `${label}须为有效的 HTTP 或 HTTPS 链接`);
  return parsed.href;
}

function items(value: unknown, label: string, limit = 6) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > limit)
    throw new HttpError(400, `${label}最多 ${limit} 条`);
  return value as unknown[];
}

function labels(value: unknown, label: string, limit: number) {
  const list = items(value, label, limit).map((item) => text(item, label, 36)!);
  return list.length ? [...new Set(list)] : undefined;
}

export function parseSubmission(value: unknown) {
  const submission = object(value, ["pageId", "expectedRevision", "profile"], "提交内容");
  const pageId = text(submission.pageId, "展示页 ID", 36, false);
  const expectedRevision = submission.expectedRevision;
  if (expectedRevision !== undefined && (typeof expectedRevision !== "number" ||
    !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !pageId))
    throw new HttpError(400, "草稿版本只用于更新已有展示页，须为正整数");
  const input = object(submission.profile, Object.keys(profileSchema.properties), "展示页资料");
  const email = text(input.email, "邮箱", 160, false);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email))
    throw new HttpError(400, "邮箱地址格式不正确");
  const experience = items(input.experience, "经历").map((item) => {
    const entry = object(item, ["role", "organization", "period", "description"], "经历");
    return {
      role: text(entry.role, "角色或职位", 100)!,
      organization: text(entry.organization, "组织名称", 100, false),
      period: text(entry.period, "经历时间", 60, false),
      description: text(entry.description, "经历介绍", 400, false),
    };
  });
  const profile: ProfileContent = {
    name: text(input.name, "姓名", 60)!,
    headline: text(input.headline, "一句话介绍", 120, false),
    location: text(input.location, "所在地", 80, false),
    availability: text(input.availability, "当前状态", 80, false),
    bio: text(input.bio, "简介", 1000, false),
    avatarUrl: input.avatarUrl === sampleAvatarPath ? sampleAvatarPath : webUrl(input.avatarUrl, "头像地址"),
    email,
    skills: labels(input.skills, "技能", 10),
    experience: experience.length ? experience : undefined,
    projects: items(input.projects, "项目").map((item) => {
      const project = object(item, ["title", "description", "url", "imageUrl", "tags"], "项目");
      return {
        title: text(project.title, "项目名称", 80)!,
        description: text(project.description, "项目介绍", 400, false),
        url: webUrl(project.url, "项目链接"),
        imageUrl: webUrl(project.imageUrl, "项目图片"),
        tags: labels(project.tags, "项目标签", 5),
      };
    }),
    links: items(input.links, "链接").map((item) => {
      const link = object(item, ["label", "url"], "链接");
      return { label: text(link.label, "链接名称", 60)!, url: webUrl(link.url, "链接地址", true)! };
    }),
  };
  if (JSON.stringify(profile).length > 6000)
    throw new HttpError(400, "展示页资料总长度超过 6000 字，请精简项目介绍或链接");
  return { pageId, expectedRevision, profile };
}
