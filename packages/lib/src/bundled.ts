// Templates by name below a root directory that holds one directory per
// template, and the loader of one template's manifest. A verb that renders
// takes the root as an input and defaults it to `templatesRoot()`, the one
// place that knows where the bundled templates are; the engine reads them as
// it reads any template directory (`@plexus-ms/cli-template`), with the
// version a checkout's templates are rendered at (templateVersion.ts).
import { join } from 'node:path';
import type { Manifest, TemplateDirectory } from '@plexus-ms/cli-template';
import { engine } from './engine.ts';
import { RESERVED_KEYS } from './marker.ts';
import { isDirectory } from './templatesRoot.ts';
import { sourceVersion, VARIABLES_FILE, variablesText } from './templateVersion.ts';

/** The directory of the template `name` below `root`; rejects when `name` is no template name or no such template is there. */
export async function templateDirectory(root: string, name: string): Promise<string> {
  const { TEMPLATE_NAME } = await engine();
  if (!TEMPLATE_NAME.test(name))
    throw new Error(`${JSON.stringify(name)} is not a template name: lowercase letters, digits and hyphens`);
  const dir = join(root, name);
  if (!isDirectory(dir)) throw new Error(`no template ${name} in ${root}`);
  return dir;
}

/**
 * The template `name` below `root`, read once: its manifest (questions with
 * their defaults and help, reads, policies, birth commands) and its tree for
 * the engine's `render`. Rejects naming the root when the template is not
 * there, listing every problem when its manifest cannot be read, and when it
 * declares a question named like a key of the marker (`RESERVED_KEYS`), which
 * the marker's own keys would shadow. A template of a checkout that carries no
 * `variables.json` is read with the one of the checkout's version, as
 * templateVersion.ts says.
 */
export async function readTemplate(root: string, name: string): Promise<TemplateDirectory> {
  const { readTemplateDirectory } = await engine();
  const template = await readTemplateDirectory(await templateDirectory(root, name));
  const version = template.tree.has(VARIABLES_FILE) ? undefined : sourceVersion(root);
  const tree = version === undefined ? template.tree : new Map(template.tree).set(VARIABLES_FILE, entryOf(version));
  const reserved = template.manifest.questions
    .map((q) => q.name)
    .filter((q) => (RESERVED_KEYS as readonly string[]).includes(q));
  if (reserved.length > 0)
    throw new Error(
      `template ${name} declares ${reserved.map((q) => `\`${q}\``).join(', ')}, which ${reserved.length === 1 ? 'is a key' : 'are keys'} of the marker and no question's name: rename it in the template`,
    );
  return { ...template, tree };
}

/** The variables file of `version`, as a tree entry. */
const entryOf = (version: string) => ({ bytes: new TextEncoder().encode(variablesText(version)), mode: 0o100644 });

/** The manifest of the template `name` below `root`, with `readTemplate`'s refusals. */
export async function loadTemplate(root: string, name: string): Promise<Manifest> {
  return (await readTemplate(root, name)).manifest;
}
