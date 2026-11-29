import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { LocalSkills } from '../daemon/workspace/skills.mjs';
import { ChatHandler } from '../daemon/lib/chat-handler.mjs';

async function makeSkill(root, name, description) {
  const dir = path.join(root, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(dir + '/SKILL.md', `---\nname: ${name}\ndescription: ${description}\n---\n\nRule for ${name}.\n`);
}

test('always-on skills are injected regardless of query and survive the cap', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nokta-skills-'));
  await makeSkill(root, 'alpha-rule', 'alpha rule');
  await makeSkill(root, 'beta-rule', 'beta rule');
  await makeSkill(root, 'gamma-rule', 'gamma rule');
  await makeSkill(root, 'delta-rule', 'delta rule');
  await makeSkill(root, 'epsilon-rule', 'epsilon rule');

  const skills = new LocalSkills(root, { always: 'alpha-rule,beta-rule,missing-rule' });
  const selected = await skills.select('gamma');

  const names = selected.map((s) => s.name);
  assert.ok(names.includes('alpha-rule'), 'first always-on skill must be enforced');
  assert.ok(names.includes('beta-rule'), 'second always-on skill must be enforced');
  assert.ok(names.includes('gamma-rule'), 'relevant skill must still be selected');
  assert.equal(selected.filter((s) => s.always).length, 2);
  assert.ok(names.length <= 6, 'always skills plus the 4-skill cap');
  await fs.rm(root, { recursive: true, force: true });
});

test('chat prompts include the full body of always-on skills', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nokta-skills-'));
  await makeSkill(root, 'core-rule', 'core rule');
  const handler = new ChatHandler(
    {},
    { projectRoot: root, skills: new LocalSkills(root, { always: 'core-rule' }) },
  );
  const prompt = await handler._buildSystemPrompt([{ role: 'user', content: 'hello' }], null);
  assert.match(prompt, /## Mandatory Skills/);
  assert.match(prompt, /Rule for core-rule\./);
  await fs.rm(root, { recursive: true, force: true });
});

test('empty query still returns always-on skills', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nokta-skills-'));
  await makeSkill(root, 'core-rule', 'core rule');
  const skills = new LocalSkills(root, { always: 'core-rule' });
  const selected = await skills.select('');
  assert.equal(selected.length, 1);
  assert.equal(selected[0].name, 'core-rule');
  await fs.rm(root, { recursive: true, force: true });
});
