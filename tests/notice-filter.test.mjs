import assert from 'node:assert/strict'
import test from 'node:test'
import { oneBotEventPath } from '../dsh-onebot/lib/onebot.js'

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
