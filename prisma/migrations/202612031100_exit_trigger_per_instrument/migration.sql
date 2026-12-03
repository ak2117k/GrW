-- One ARMED stop per tracker AND instrument (was one per tracker): a tighter stop on the underlying can be armed
-- beside the entry's stop on the option price. Wider than the old index, so existing rows always satisfy it.
CREATE UNIQUE INDEX "sentinel_exit_triggers_one_armed_per_instrument"
    ON "sentinel_exit_triggers"("trackerId", "instrument") WHERE "status" = 'ARMED';
DROP INDEX "sentinel_exit_triggers_one_armed_per_tracker";
