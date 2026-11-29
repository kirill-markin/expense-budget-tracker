import * as cdk from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as actions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as logs from "aws-cdk-lib/aws-logs";
import type * as sns from "aws-cdk-lib/aws-sns";
import type { Construct } from "constructs";
import type { WebsiteAnalyticsResources } from "./website-analytics";

export function websiteAnalyticsMonitoring(
  scope: Construct,
  { collector, dailyKeyExpiry, writer, retention, queue, deadLetters }: WebsiteAnalyticsResources,
  accessLog: logs.ILogGroup,
  retentionEnabled: boolean,
  topic: sns.ITopic,
): void {
  const period = cdk.Duration.minutes(5);
  const count = { period, statistic: "Sum" };
  const namespace = "ExpenseBudgetTracker/WebsiteAnalytics";
  const filterMetric = (
    group: logs.ILogGroup, name: string, pattern: logs.IFilterPattern, metricValue: string,
  ): cloudwatch.Metric => new logs.MetricFilter(scope, name, {
    logGroup: group, filterPattern: pattern, metricNamespace: namespace, metricName: name, metricValue,
  }).metric(count);
  const collectorOutcome = (outcome: string): logs.IFilterPattern =>
    logs.FilterPattern.all(
      logs.FilterPattern.stringValue("$.action", "=", "collector_outcome"),
      logs.FilterPattern.stringValue("$.outcome", "=", outcome),
    );
  filterMetric(collector.logGroup, "CollectorAccepted", collectorOutcome("accepted"), "1");
  filterMetric(collector.logGroup, "CollectorRejected", collectorOutcome("rejected"), "1");
  const collectorUnavailable = filterMetric(collector.logGroup, "CollectorUnavailable", logs.FilterPattern.literal(
    '{ $.action = "collector_outcome" && ($.code = "collector_unavailable" || $.code = "publisher_unavailable" || $.code = "catalog_unavailable") }',
  ), "1");
  const gatewayThrottled = filterMetric(accessLog, "GatewayThrottled", logs.FilterPattern.stringValue("$.status", "=", "429"), "1");
  const writerFailures = filterMetric(writer.logGroup, "WriterFailures", logs.FilterPattern.numberValue("$.writeFailed", ">", 0), "$.writeFailed");
  const writerInvalid = filterMetric(writer.logGroup, "WriterInvalid", logs.FilterPattern.numberValue("$.invalid", ">", 0), "$.invalid");
  const retentionRuns = filterMetric(retention.logGroup, "RetentionRuns", logs.FilterPattern.stringValue("$.action", "=", "retention_succeeded"), "1");
  const retentionSaturated = filterMetric(retention.logGroup, "RetentionSaturated", logs.FilterPattern.numberValue("$.purged", "=", 1000), "1");
  const dailyKeyExpiryRuns = filterMetric(dailyKeyExpiry.logGroup, "DailyKeyExpiryRuns",
    logs.FilterPattern.stringValue("$.action", "=", "daily_key_expiry_succeeded"), "1");

  const alarm = (id: string, metric: cloudwatch.IMetric, threshold: number, evaluationPeriods: number): void => {
    const instance = new cloudwatch.Alarm(scope, id, {
      metric, threshold, evaluationPeriods,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    instance.addAlarmAction(new actions.SnsAction(topic));
  };
  alarm("CollectorUnavailableAlarm", collectorUnavailable, 1, 2);
  alarm("CollectorErrorsAlarm", collector.metricErrors(count), 1, 1);
  alarm("GatewayThrottledAlarm", gatewayThrottled, 1, 2);
  alarm("WriterErrorsAlarm", writer.metricErrors(count), 1, 1);
  alarm("WriterFailuresAlarm", writerFailures, 1, 1);
  alarm("WriterInvalidAlarm", writerInvalid, 1, 1);
  alarm("QueueAgeAlarm", queue.metricApproximateAgeOfOldestMessage({ period, statistic: "Maximum" }), 300, 2);
  alarm("DeadLettersAlarm", deadLetters.metricApproximateNumberOfMessagesVisible({ period, statistic: "Maximum" }), 1, 1);
  alarm("RetentionErrorsAlarm", retention.metricErrors(count), 1, 1);
  alarm("RetentionSaturatedAlarm", retentionSaturated, 1, 3);
  alarm("DailyKeyExpiryErrorsAlarm", dailyKeyExpiry.metricErrors(count), 1, 1);
  new cloudwatch.Alarm(scope, "DailyKeyExpiryMissedAlarm", {
    metric: dailyKeyExpiryRuns, threshold: 1, evaluationPeriods: 3,
    comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.BREACHING,
  }).addAlarmAction(new actions.SnsAction(topic));
  if (retentionEnabled) {
    new cloudwatch.Alarm(scope, "RetentionMissedAlarm", {
      metric: retentionRuns, threshold: 1, evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    }).addAlarmAction(new actions.SnsAction(topic));
  }
}
