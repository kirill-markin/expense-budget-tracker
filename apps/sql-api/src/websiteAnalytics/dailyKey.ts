import {
  ConditionalCheckFailedException, GetItemCommand, UpdateItemCommand, type DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { randomBytes } from "node:crypto";
import { utcDay } from "./contracts.js";

const DAY_MS = 86_400_000;
const IO_TIMEOUT_MS = 2_000;
const KEY_BYTES = 32;
const names = { "#day": "day", "#keys": "keys" };
const olderDay = "attribute_not_exists(#day) OR #day < :day";

export const createDailyKeyStore = (client: DynamoDBClient, tableName: string, recordId: string, now: () => number) => {
  const record = { TableName: tableName, Key: { id: { S: recordId } } };
  const currentDay = (): string => utcDay(new Date(now()).toISOString());

  const getDailyHashKey = async (day: string): Promise<Buffer | undefined> => {
    if (day !== currentDay()) return undefined;
    const untilMidnight = Date.parse(`${day}T00:00:00.000Z`) + DAY_MS - now();
    if (untilMidnight <= 0) return undefined;
    const options = { abortSignal: AbortSignal.timeout(Math.min(IO_TIMEOUT_MS, untilMidnight)) };
    // Project the requested day's map entry so a new day never reads the obsolete key.
    const read = async () => {
      const { Item } = await client.send(new GetItemCommand({
        ...record,
        ConsistentRead: true,
        ProjectionExpression: "#day, #keys.#requested",
        ExpressionAttributeNames: { ...names, "#requested": day },
      }), options);
      const storedDay = Item?.day?.S;
      const key = Item?.keys?.M?.[day]?.B;
      if ((Item !== undefined && (storedDay === undefined || !/^\d{4}-\d{2}-\d{2}$/u.test(storedDay)))
        || (key !== undefined && (storedDay !== day || key.byteLength !== KEY_BYTES))) {
        throw new Error("Invalid website analytics daily-key record");
      }
      return { storedDay, key };
    };

    try {
      const before = await read();
      if (day !== currentDay() || (before.storedDay !== undefined && before.storedDay > day)) return undefined;
      if (before.key !== undefined) return Buffer.from(before.key);

      const key = randomBytes(KEY_BYTES);
      try {
        await client.send(new UpdateItemCommand({
          ...record,
          ConditionExpression: `${olderDay} OR (#day = :day AND attribute_not_exists(#keys))`,
          UpdateExpression: "SET #day = :day, #keys = :keys",
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: { ":day": { S: day }, ":keys": { M: { [day]: { B: key } } } },
        }), options);
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
        if (day !== currentDay()) return undefined;
        const winner = await read();
        if (day !== currentDay() || (winner.storedDay !== undefined && winner.storedDay > day)) return undefined;
        if (winner.key === undefined) throw new Error("Website analytics daily-key race did not produce a same-day key");
        return Buffer.from(winner.key);
      }
      return day === currentDay() ? key : undefined;
    } catch (error) {
      if (day !== currentDay()) return undefined;
      throw error;
    }
  };

  const expire = async (): Promise<boolean> => {
    try {
      await client.send(new UpdateItemCommand({
        ...record,
        ConditionExpression: olderDay,
        UpdateExpression: "SET #day = :day REMOVE #keys",
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: { ":day": { S: currentDay() } },
        ReturnValues: "NONE",
        ReturnValuesOnConditionCheckFailure: "NONE",
      }), { abortSignal: AbortSignal.timeout(IO_TIMEOUT_MS) });
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  };

  return { getDailyHashKey, expire };
};
