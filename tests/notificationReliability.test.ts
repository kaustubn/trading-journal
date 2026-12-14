import { DeliveryRejected, DeliveryPartial } from '../src/services/alertDelivery';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendTelegram, deliver, type AlertUser } from '../src/services/alertsEngine';
import * as webPush from '../src/services/webPush';
import { PushDeliveryUnconfirmed } from '../src/services/pushDestination';

const recipient = {user_id: 1, tg: true, push: true, token: 'synthetic', chat: '101'} as AlertUser;

test('an HTTP success without a matching Telegram receipt stays unconfirmed', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch');
  for (const payload of [{}, {ok:true,result:{message_id:1,chat:{id:102}}}, {ok:true,result:{chat:{id:101}}}]) {
    fetchMock.mock.mockImplementation(async () => Response.json(payload));
    await assert.rejects(sendTelegram('synthetic','101','sample'), PushDeliveryUnconfirmed);
  }
  fetchMock.mock.mockImplementation(async () => Response.json({ok:true,result:{message_id:3,chat:{id:101}}}));
  await sendTelegram('synthetic','101','sample');
});

test('one provider acceptance cannot hide a lost acknowledgement from another channel', async t => {
  t.mock.method(globalThis,'fetch',async () => { throw Error('dropped'); });
  t.mock.method(webPush,'pushUser',async () => 1);
  await assert.rejects(deliver(recipient,'sample',''), PushDeliveryUnconfirmed);
});

test('only explicit provider refusals can authorize a retry', async t => {
  const f=t.mock.method(globalThis,'fetch');
  f.mock.mockImplementation(async()=>Response.json({ok:false,error_code:429,parameters:{retry_after:180}},{status:429}));
  await assert.rejects(sendTelegram('synthetic','101','sample'), (e:unknown)=> e instanceof DeliveryRejected && e.retrySeconds===180);
  f.mock.mockImplementation(async()=>Response.json({ok:false,error_code:403},{status:403}));
  await assert.rejects(sendTelegram('synthetic','101','sample'), (e:unknown)=> e instanceof DeliveryRejected && e.retrySeconds===0);
  t.mock.method(webPush,'pushUser',async ()=>1);
  await assert.rejects(deliver(recipient,'sample',''),DeliveryPartial);
  f.mock.mockImplementation(async()=>Response.json({ok:false,error_code:500},{status:500}));
  await assert.rejects(sendTelegram('synthetic','101','sample'),PushDeliveryUnconfirmed);
});
