import {
  ConditionalCheckFailedException, DynamoDBClient, GetItemCommand, UpdateItemCommand, type GetItemCommandOutput,
} from "@aws-sdk/client-dynamodb";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createDailyKeyStore } from "./dailyKey.js";

const day = "2026-11-29";
const nextDay = "2026-11-30";
const midnight = Date.parse(`${nextDay}T00:00:00Z`);
const conditionFailed = new ConditionalCheckFailedException({ $metadata: {}, message: "Condition failed" });
type Command = GetItemCommand | UpdateItemCommand;

const setup = (t: TestContext) => {
  const client = new DynamoDBClient({});
  const clock = { now: midnight - 60_000 };
  const commands: Command[] = [];
  const replies: ((command: Command) => GetItemCommandOutput)[] = [];
  t.mock.method(client, "send", async (command: Command) => {
    commands.push(command);
    const reply = replies.shift();
    assert.ok(reply, "Unexpected DynamoDB request");
    return reply(command);
  });
  t.after(() => {
    assert.equal(replies.length, 0);
    client.destroy();
  });
  const store = createDailyKeyStore(client, "daily-key-test", "current", () => clock.now);
  return { store, clock, commands, replies };
};

test("concurrent collectors use the same 32-byte winner after one consistent race read", async (t) => {
  const { store, commands, replies } = setup(t);
  let winner: Uint8Array | undefined;
  replies.push(
    () => ({ $metadata: {} }),
    () => ({ $metadata: {} }),
    (command) => {
      assert.ok(command instanceof UpdateItemCommand);
      winner = command.input.ExpressionAttributeValues?.[":keys"]?.M?.[day]?.B;
      assert.equal(winner?.byteLength, 32);
      return { $metadata: {} };
    },
    () => { throw conditionFailed; },
    () => {
      assert.ok(winner);
      return { $metadata: {}, Item: { day: { S: day }, keys: { M: { [day]: { B: winner } } } } };
    },
  );
  const keys = await Promise.all([store.getDailyHashKey(day), store.getDailyHashKey(day)]);
  assert.ok(winner);
  assert.deepEqual(keys, [Buffer.from(winner), Buffer.from(winner)]);
  assert.equal(commands.length, 5);
  for (const command of commands.filter((command) => command instanceof GetItemCommand)) {
    assert.equal(command.input.ConsistentRead, true);
    assert.equal(command.input.ProjectionExpression, "#day, #keys.#requested");
    assert.equal(command.input.ExpressionAttributeNames?.["#requested"], day);
  }
  for (const command of commands.filter((command) => command instanceof UpdateItemCommand)) {
    assert.match(command.input.ConditionExpression ?? "", /#day < :day OR \(#day = :day AND attribute_not_exists\(#keys\)\)/u);
  }
});

test("a rollover during key lookup, creation, or conflict recovery refuses the stale day", async (t) => {
  const { store, clock, commands, replies } = setup(t);
  const roll = (): GetItemCommandOutput => {
    clock.now = midnight;
    return { $metadata: {} };
  };
  replies.push(roll);
  assert.equal(await store.getDailyHashKey(day), undefined);
  assert.equal(await store.getDailyHashKey(day), undefined);
  assert.equal(commands.length, 1);

  clock.now = midnight - 60_000;
  replies.push(() => ({ $metadata: {} }), roll);
  assert.equal(await store.getDailyHashKey(day), undefined);
  assert.equal(commands.length, 3);

  clock.now = midnight - 60_000;
  replies.push(
    () => ({ $metadata: {} }),
    () => { throw conditionFailed; },
    roll,
  );
  assert.equal(await store.getDailyHashKey(day), undefined);
  assert.equal(commands.length, 6);
});

test("expiry advances an idle day and a same-day or stale expiry is a no-op", async (t) => {
  const { store, clock, commands, replies } = setup(t);
  clock.now = midnight;
  replies.push(
    () => ({ $metadata: {} }),
    () => { throw conditionFailed; },
    () => { throw conditionFailed; },
  );
  assert.equal(await store.expire(), true);
  assert.equal(await store.expire(), false);
  clock.now = midnight - 60_000;
  assert.equal(await store.expire(), false);
  assert.equal(commands.length, 3);
  for (const [index, command] of commands.entries()) {
    assert.ok(command instanceof UpdateItemCommand);
    assert.equal(command.input.ConditionExpression, "attribute_not_exists(#day) OR #day < :day");
    assert.equal(command.input.UpdateExpression, "SET #day = :day REMOVE #keys");
    assert.deepEqual(command.input.ExpressionAttributeValues, { ":day": { S: index === 2 ? day : nextDay } });
    assert.equal(command.input.ReturnValues, "NONE");
    assert.equal(command.input.ReturnValuesOnConditionCheckFailure, "NONE");
  }
});
