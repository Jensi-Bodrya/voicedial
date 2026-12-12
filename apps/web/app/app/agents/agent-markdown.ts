import type { TemplateKey } from '@voice/contracts';
import { EMPTY_BRIEF, type BusinessBrief } from './business-fields';
import type { SpeechProfile } from './speech-fields';
import type { AgentSpec } from './spec-types';

export type LegacyAgentConfiguration = {
  templateKey: TemplateKey;
  identity: string;
  business: BusinessBrief;
};

type AgentConfiguration = { name: string; speech: SpeechProfile } & (
  { spec: AgentSpec } | LegacyAgentConfiguration
);

export function downloadAgentMarkdown(configuration: AgentConfiguration) {
  const json = JSON.stringify({ formatVersion: 1, ...configuration }, null, 2);
  const markdown = ['# Agent configuration', '', '```json', json, '```', ''].join('\n');
  const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
  const link = document.createElement('a');
  const filename = configuration.name
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  link.href = url;
  link.download = `${filename || 'agent'}.md`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** A problem with an imported agent file, with each detail the customer should fix. */
export class AgentFileError extends Error {
  constructor(message: string, public details: string[] = []) {
    super(message);
    this.name = 'AgentFileError';
  }
}

type Issues = { issues: Array<{ path: Array<string | number>; message: string }> };

/** Every validation problem with the place in the file it applies to, such as "speech → voice". */
function problems(error: Issues, root: string): AgentFileError {
  const details = error.issues
    .slice(0, 8)
    .map((issue) => `${[root, ...issue.path].join(' → ')}: ${issue.message}`);
  return new AgentFileError(
    details.length === 1
      ? `Fix this in the file, then upload it again: ${details[0]}`
      : 'Fix these details in the file, then upload it again.',
    details.length === 1 ? [] : details,
  );
}

/** The exported JSON, from the Markdown export, a copy of it with edits, or the bare JSON. */
function configurationJson(text: string): string | null {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (trimmed.startsWith('{')) return trimmed;
  return /```[ \t]*(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n[ \t]*```/i.exec(trimmed)?.[1] ?? null;
}

/** Where JSON.parse stopped, as a line number in the file. */
function jsonErrorLine(error: unknown, json: string, text: string): number | null {
  const position = /position (\d+)/.exec(error instanceof Error ? error.message : '')?.[1];
  if (position === undefined) return null;
  const offset = text.indexOf(json);
  const before = text.slice(0, Math.max(0, offset) + Number(position));
  return before.split('\n').length;
}

export async function readAgentMarkdown(file: File): Promise<AgentConfiguration> {
  if (file.size > 256 * 1024) {
    throw new AgentFileError('Choose an agent file under 256 KB. Files downloaded with Export agent are much smaller.');
  }
  if (/\.(docx?|pdf|xlsx?|png|jpe?g)$/i.test(file.name)) {
    throw new AgentFileError('Choose the Markdown (.md) file downloaded with Export agent.');
  }
  const markdown = await file.text();
  const json = configurationJson(markdown);
  if (!json) {
    throw new AgentFileError(
      'This file has no agent configuration in it. Choose a Markdown file downloaded with Export agent; it holds the agent as a block of JSON between ``` lines.',
    );
  }

  let data: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    data = parsed as Record<string, unknown>;
  } catch (error) {
    const line = jsonErrorLine(error, json, markdown.replace(/^\uFEFF/, ''));
    throw new AgentFileError(
      line
        ? `The agent configuration has a formatting mistake near line ${line}, such as a missing comma or quote mark. Fix it in a text editor, or export the agent again.`
        : 'The agent configuration in this file is not valid JSON. Fix it in a text editor, or export the agent again.',
    );
  }
  if (data.formatVersion !== undefined && data.formatVersion !== 1) {
    throw new AgentFileError('This agent file comes from a newer version of VoiceDial. Export the agent again from this workspace.');
  }
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!name || name.length > 160)
    throw new AgentFileError('Give the agent a "name" between 1 and 160 characters in the file.');

  const { AgentBusiness, AgentSpec, AgentSpeech, TemplateKey } = await import('@voice/contracts');
  const speech = AgentSpeech.safeParse(data.speech);
  if (!speech.success) throw problems(speech.error, 'speech');
  if ('spec' in data) {
    const spec = AgentSpec.safeParse(data.spec);
    if (!spec.success) throw problems(spec.error, 'spec');
    if (spec.data.languages.start !== speech.data.language) {
      throw new AgentFileError(
        `The starting language (spec → languages → start: "${spec.data.languages.start}") must match the speech language (speech → language: "${speech.data.language}").`,
      );
    }
    return { name, speech: speech.data, spec: spec.data };
  }

  const template = TemplateKey.safeParse(data.templateKey);
  if (!template.success) {
    throw new AgentFileError(
      'This file has neither a "spec" nor a known "templateKey". Choose a file downloaded with Export agent.',
    );
  }
  if (typeof data.identity !== 'string' || !data.identity.trim()) {
    throw new AgentFileError('Enter the agent’s spoken name as "identity" in the file.');
  }
  const business = AgentBusiness.safeParse(data.business);
  if (data.business !== undefined && !business.success) throw problems(business.error, 'business');
  return {
    name,
    speech: speech.data,
    business: business.success
      ? business.data
      : {
          ...EMPTY_BRIEF,
          useCase: template.data === 'open_conversation' ? 'custom' : template.data,
        },
    templateKey: template.data,
    identity: data.identity,
  };
}
