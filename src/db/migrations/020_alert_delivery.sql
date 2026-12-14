-- Disposable qualification only. Drain dispatchers before changing application versions.
-- An old reservation is evidence of a possible send. It is never implicitly retryable.
ALTER TABLE alert_log
  ADD COLUMN delivery_outcome text NOT NULL DEFAULT 'held',
  ADD COLUMN attempt_count smallint NOT NULL DEFAULT 0,
  ADD COLUMN retry_after timestamptz,
  ADD CONSTRAINT alert_delivery_state CHECK (
    delivery_outcome IN ('held','accepted','retryable','rejected','partial','suppressed')
    AND attempt_count BETWEEN 0 AND 3
    AND ((delivery_outcome = 'retryable') = (retry_after IS NOT NULL))
    AND (delivery_outcome <> 'retryable' OR attempt_count BETWEEN 1 AND 2)
  );
