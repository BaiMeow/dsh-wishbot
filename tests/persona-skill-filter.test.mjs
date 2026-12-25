import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isCodingAgentSection,
  shouldDropInjectedContext,
  shouldDropInjectedMessage,
  shouldStripSystemPromptSection,
} from '../dsh-onebot/lib/persona.js'

test('isCodingAgentSection filters skill, runtime-context, and coding-agent identity sections', () => {
  for (const name of [
    'identity',
    'base:identity',
    'dsh:identity',
    'agent:identity',
    'harness:identity',
    'harness:anything',
    'runtime-context',
    'runtime_context',
    'runtime:context',
    'skill',
    'skills',
    'skill-catalog',
    'skills-catalog',
    'skill:policy',
    'skills:available',
    'skill-instructions',
    'skills-index',
    'tool:skill',
    'tool:skills',
    'SKILL:CATALOG',
  ]) {
    assert.equal(isCodingAgentSection(name), true, `expected section "${name}" to be filtered`)
  }
  assert.equal(isCodingAgentSection('atri:identity'), false)
  assert.equal(isCodingAgentSection('custom:note'), false)
})

test('shouldStripSystemPromptSection matches coding-agent boilerplate by text while keeping ATRI identity', () => {
  assert.equal(
    shouldStripSystemPromptSection({
      name: 'some:unknown-name',
      text: 'You are a coding agent powered by the ~deepseek/deepseek-flash-latest model.',
    }),
    true,
  )
  assert.equal(
    shouldStripSystemPromptSection({
      name: 'other',
      content: '<runtime-context>cwd: /workspace</runtime-context>',
    }),
    true,
  )
  assert.equal(
    shouldStripSystemPromptSection({
      name: 'other',
      text: '<skill-catalog>...</skill-catalog>',
    }),
    true,
  )
  assert.equal(
    shouldStripSystemPromptSection({
      name: 'atri:identity',
      text: '我是 ATRI（亚托莉）...',
    }),
    false,
  )
  assert.equal(
    shouldStripSystemPromptSection({
      name: 'workspace:rules',
      text: 'Keep replies concise and friendly.',
    }),
    false,
  )
})

test('shouldDropInjectedContext drops skill-related and runtime-context synthetic sources', () => {
  for (const source of [
    { kind: 'skill-catalog' },
    { kind: 'skills-catalog' },
    { kind: 'skill' },
    { kind: 'skills' },
    { kind: 'other', form: 'catalog' },
    { kind: 'runtime-context' },
    { kind: 'runtime_context' },
  ]) {
    assert.equal(shouldDropInjectedContext(source), true, `expected source ${JSON.stringify(source)} to be dropped`)
  }
  assert.equal(shouldDropInjectedContext({ kind: 'user' }), false)
  assert.equal(shouldDropInjectedContext({ kind: 'tool' }), false)
  assert.equal(shouldDropInjectedContext({ kind: 'instructions' }), false)
})

test('shouldDropInjectedMessage drops runtime-context and skill-catalog messages even without source.kind', () => {
  assert.equal(
    shouldDropInjectedMessage({ content: '<runtime-context>foo</runtime-context>' }),
    true,
  )
  assert.equal(
    shouldDropInjectedMessage({ content: [{ type: 'text', text: '<skill-catalog>\n- foo\n</skill-catalog>' }] }),
    true,
  )
  assert.equal(
    shouldDropInjectedMessage({ source: { kind: 'custom' }, text: '<available_skills>bar</available_skills>' }),
    true,
  )
  assert.equal(
    shouldDropInjectedMessage({ source: { kind: 'user' }, content: '<runtime-context>quoted by user</runtime-context>' }),
    false,
  )
  assert.equal(
    shouldDropInjectedMessage({ source: { kind: 'instructions' }, content: 'AGENTS.md rules' }),
    false,
  )
})
