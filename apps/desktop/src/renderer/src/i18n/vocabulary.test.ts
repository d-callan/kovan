/// <reference types="node" />
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { TR } from './tr';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..');

function sourceFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (
        /\.tsx?$/.test(name) &&
        !name.endsWith('.test.ts') &&
        !name.endsWith('.test.tsx') &&
        path !== join(HERE, 'tr.ts')
      )
        files.push(path);
    }
  };
  walk(SRC);
  return files;
}

function templateText(node: ts.TemplateExpression): string {
  return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join('${…}');
}

/** API names, routes, permissions, events, keys and CSS classes stay `session` until the final schema cutover. */
function technical(text: string): boolean {
  return (
    text.startsWith('/api/') ||
    text.startsWith('./') ||
    text.startsWith('../') ||
    text === 'session' ||
    text === 'sessions' ||
    text === 'sessionId' ||
    text === 'go.sessions' ||
    text === 'first-session' ||
    text.startsWith('session.') ||
    text.startsWith('session:') ||
    text.startsWith('session-') ||
    text.startsWith('nav-session') ||
    text.startsWith('project-session') ||
    text.includes('node-session')
  );
}

describe('desktop task vocabulary', () => {
  it('does not show sessions as the work people manage', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles()) {
      // Agent-role prompts use "session" in the ordinary web-security sense (session management),
      // not as Kovan's shared-work object.
      if (file.endsWith(join('data', 'agentRolePrompts.ts'))) continue;
      const text = readFileSync(file, 'utf8');
      const source = ts.createSourceFile(
        file,
        text,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const visit = (node: ts.Node) => {
        let shown: string | null = null;
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) shown = node.text;
        else if (ts.isTemplateExpression(node)) shown = templateText(node);
        else if (ts.isJsxText(node)) shown = node.getText(source).replace(/\s+/g, ' ').trim();
        if (shown && /session/i.test(shown) && !technical(shown)) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          offenders.push(`${relative(SRC, file)}:${line + 1}: ${shown.slice(0, 160)}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(offenders).toEqual([]);
  });

  it('keeps session vocabulary out of the Turkish catalog too', () => {
    expect(
      Object.entries(TR).filter(([en, text]) => /session/i.test(en) || /oturum/i.test(text)),
    ).toEqual([]);
  });
});
