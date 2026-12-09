import { useState, type ReactNode } from "react";
import { ArrowUpRight, Mail, MapPin } from "lucide-react";
import type { ProfileContent } from "../../profiles/content.ts";
import { cn } from "./utils";
import "./profile.css";

function ProfileSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="profile-section" aria-labelledby={id + "-title"}>
      <h2 id={id + "-title"}>{title}</h2>
      <div className="profile-section-body">{children}</div>
    </section>
  );
}

function InlineDetails({ values, label }: { values: string[]; label: string }) {
  return (
    <ul aria-label={label} className="profile-inline-details">
      {values.map((value) => <li key={value}>{value}</li>)}
    </ul>
  );
}

function ProjectImage({ url }: { url: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return <img src={url} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)}
    className="profile-project-image" />;
}

export function ProfilePreview({ profile }: { profile: ProfileContent }) {
  const [failedAvatar, setFailedAvatar] = useState<string>();
  const portrait = profile.avatarUrl && profile.avatarUrl !== failedAvatar ? profile.avatarUrl : undefined;
  const hasContact = Boolean(profile.email || profile.links.length);
  const navigation = [
    { id: "about", title: "关于", visible: Boolean(profile.bio) },
    { id: "skills", title: "技能", visible: Boolean(profile.skills?.length) },
    { id: "projects", title: "项目", visible: Boolean(profile.projects.length) },
    { id: "experience", title: "经历", visible: Boolean(profile.experience?.length) },
    { id: "contact", title: "联系", visible: hasContact },
  ].filter(({ visible }) => visible);

  return (
    <article className="profile-preview">
      <section className={cn("profile-hero", portrait && "profile-hero-with-portrait")} aria-labelledby="profile-name">
        <div className="profile-hero-copy">
          <h1 id="profile-name">{profile.name}</h1>
          {profile.headline && <p className="profile-headline">{profile.headline}</p>}
          {(profile.location || profile.availability) && <div className="profile-meta">
            {profile.location && <span><MapPin aria-hidden="true" />{profile.location}</span>}
            {profile.availability && <span><i aria-hidden="true" />{profile.availability}</span>}
          </div>}
          {hasContact && <a className="profile-text-link profile-contact-jump" href="#contact">联系我<ArrowUpRight /></a>}
        </div>
        {portrait && <img
          className="profile-portrait" src={portrait} alt={`${profile.name}的头像`}
          referrerPolicy="no-referrer" onError={() => setFailedAvatar(portrait)}
        />}
      </section>

      {navigation.length > 1 && <nav className="profile-section-nav" aria-label="展示页区块">
        {navigation.map(({ id, title }) => <a key={id} href={`#${id}`}>{title}</a>)}
      </nav>}

      {profile.bio && <ProfileSection id="about" title="关于我">
        <p className="profile-section-copy">{profile.bio}</p>
      </ProfileSection>}

      {!!profile.skills?.length && <ProfileSection id="skills" title="技能">
        <InlineDetails values={profile.skills} label="技能列表" />
      </ProfileSection>}

      {!!profile.projects.length && <ProfileSection id="projects" title="项目">
        <ol className="profile-entries">
          {profile.projects.map((project, index) => (
            <li key={index} className="profile-project">
              <div className="min-w-0">
                <h3>{project.title}</h3>
                {project.description && <p className="profile-entry-copy">{project.description}</p>}
                {!!project.tags?.length && <InlineDetails values={project.tags} label="项目标签" />}
                {project.url && <a className="profile-text-link" href={project.url}
                  target="_blank" rel="noreferrer">查看项目<ArrowUpRight /></a>}
              </div>
              {project.imageUrl && <ProjectImage key={project.imageUrl} url={project.imageUrl} />}
            </li>
          ))}
        </ol>
      </ProfileSection>}

      {!!profile.experience?.length && <ProfileSection id="experience" title="经历">
        <ol className="profile-entries">
          {profile.experience.map((entry, index) => (
            <li key={index}>
              <div className="profile-experience-heading">
                <h3>{entry.role}</h3>
                {entry.period && <p>{entry.period}</p>}
              </div>
              {entry.organization && <p className="profile-organization">{entry.organization}</p>}
              {entry.description && <p className="profile-entry-copy">{entry.description}</p>}
            </li>
          ))}
        </ol>
      </ProfileSection>}

      {hasContact && <ProfileSection id="contact" title="联系方式">
        <ul className="profile-contact-links">
          {profile.email && <li>
            <a className="profile-text-link" href={`mailto:${encodeURIComponent(profile.email).replace(/%40/g, "@")}`}><Mail />{profile.email}</a>
          </li>}
          {profile.links.map((link, index) => (
            <li key={index}>
              <a className="profile-text-link" href={link.url} target="_blank" rel="noreferrer">{link.label}<ArrowUpRight /></a>
            </li>
          ))}
        </ul>
      </ProfileSection>}
    </article>
  );
}
