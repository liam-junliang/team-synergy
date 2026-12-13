-- Legacy defect references are unbounded text. Equality lookups can use a
-- fixed-size hash key without rejecting or rewriting long historical values.
CREATE INDEX idx_test_execution_results_defect ON test_execution_results USING hash (defect_code)
  WHERE defect_code IS NOT NULL;
