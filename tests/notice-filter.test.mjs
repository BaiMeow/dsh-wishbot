import assert from 'node:assert/strict'
import test from 'node:test'
import { NOISY_ONEBOT_NOTICES, oneBotEventPath, shouldBridgeNoticeEvent } from '../dsh-onebot/lib/onebot.js'

test('oneBotEventPath builds dot segments for notice, request, and message events', () => {
  assert.deepEqual(
    oneBotEventPath({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke' }),
    ['notice', 'notify', 'poke'],
  )
  assert.deepEqual(
    oneBotEventPath({ post_type: 'notice', notice_type: 'group_msg_emoji_like' }),
    ['notice', 'group_msg_emoji_like'],
  )
  assert.deepEqual(
    oneBotEventPath({ post_type: 'request', request_type: 'friend' }),
    ['request', 'friend'],
  )
  assert.deepEqual(
    oneBotEventPath({ post_type: 'message', message_type: 'group' }),
    ['message', 'group'],
  )
})

test('shouldBridgeNoticeEvent filters irrelevant and self pokes', () => {
  // Group poke directed at bot -> bridge
  assert.deepEqual(
    shouldBridgeNoticeEvent({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      self_id: 10000,
      group_id: 200,
      user_id: 300,
      target_id: 10000,
    }),
    { bridge: true },
  )

  // Group poke directed at bot using fallbackSelfId -> bridge
  assert.deepEqual(
    shouldBridgeNoticeEvent({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      group_id: 200,
      user_id: 300,
      target_id: '10000',
    }, '10000'),
    { bridge: true },
  )

  // Group poke directed at another member -> ignore
  assert.deepEqual(
    shouldBridgeNoticeEvent({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      self_id: 10000,
      group_id: 200,
      user_id: 300,
      target_id: 400,
    }),
    { bridge: false, reason: 'poke_not_at_bot' },
  )

  // Group poke with missing target_id -> ignore
  assert.deepEqual(
    shouldBridgeNoticeEvent({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      self_id: 10000,
      group_id: 200,
      user_id: 300,
    }),
    { bridge: false, reason: 'poke_not_at_bot' },
  )

  // Group poke with unknown self_id -> ignore
  assert.deepEqual(
    shouldBridgeNoticeEvent({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      group_id: 200,
      user_id: 300,
      target_id: 10000,
    }),
    { bridge: false, reason: 'poke_not_at_bot' },
  )

  // Bot's own poke echo -> ignore
  assert.deepEqual(
    shouldBridgeNoticeEvent({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      self_id: 10000,
      group_id: 200,
      user_id: 10000,
      target_id: 10000,
    }),
    { bridge: false, reason: 'self_poke' },
  )

  // Private poke without target_id -> bridge
  assert.deepEqual(
    shouldBridgeNoticeEvent({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      self_id: 10000,
      user_id: 300,
    }),
    { bridge: true },
  )

  // Private poke targeting someone else -> ignore
  assert.deepEqual(
    shouldBridgeNoticeEvent({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      self_id: 10000,
      user_id: 300,
      target_id: 400,
    }),
    { bridge: false, reason: 'poke_not_at_bot' },
  )

  // Non-standard notice.poke variant follows the same rule
  assert.deepEqual(
    shouldBridgeNoticeEvent({
      post_type: 'notice',
      notice_type: 'poke',
      self_id: 10000,
      group_id: 200,
      user_id: 300,
      target_id: 400,
    }),
    { bridge: false, reason: 'poke_not_at_bot' },
  )
})

test('shouldBridgeNoticeEvent suppresses emoji likes and other noisy ambient notices', () => {
  for (const fullPath of NOISY_ONEBOT_NOTICES) {
    const [, notice_type, sub_type] = fullPath.split('.')
    assert.deepEqual(
      shouldBridgeNoticeEvent({
        post_type: 'notice',
        notice_type,
        ...(sub_type ? { sub_type } : {}),
        self_id: 10000,
        group_id: 200,
        user_id: 300,
      }),
      { bridge: false, reason: 'noisy_notice' },
      `expected ${fullPath} to be filtered`,
    )
  }
})

test('shouldBridgeNoticeEvent allows meaningful notices and rejects non-notices', () => {
  for (const notice_type of ['group_increase', 'group_decrease', 'group_admin', 'group_recall', 'friend_add']) {
    assert.deepEqual(
      shouldBridgeNoticeEvent({
        post_type: 'notice',
        notice_type,
        self_id: 10000,
        group_id: 200,
        user_id: 300,
      }),
      { bridge: true },
    )
  }
  assert.deepEqual(
    shouldBridgeNoticeEvent({ post_type: 'message', message_type: 'group' }),
    { bridge: false, reason: 'not_notice' },
  )
})
