---
name: eval-fixture
description: Create, maintain, and validate deterministic evaluation fixtures for scam detection, classification, evidence verification, and AI model evaluation.
---

# Evaluation Fixture Engineering

When creating or modifying evaluation fixtures:

1. Use synthetic data or appropriately anonymized data.
2. Never include real users personal information, financial credentials, or private messages.
3. Include legitimate, suspicious, and malicious scenarios.
4. Include straightforward and difficult edge cases.
5. Make expected outputs explicit.
6. Ensure fixtures are deterministic and reproducible.
7. Avoid data leakage between training and evaluation datasets.
8. Include false positives and false negatives.
9. Include ambiguous cases where the correct answer is uncertainty.
10. Version fixtures when expected outputs change.

## Required Fixture Metadata

- fixture_id
- scenario_category
- input
- expected_classification
- expected_evidence
- expected_confidence_range
- difficulty
- edge_case
- evaluation_notes

## Validation Requirements

- Validate the fixture schema.
- Check for duplicate fixtures.
- Check expected labels.
- Check for missing fields.
- Confirm deterministic behavior.
- Ensure the fixture tests the intended functionality.

## Important

Never modify expected outputs merely to make a failing model pass.
