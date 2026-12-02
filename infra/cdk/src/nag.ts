import { Validations } from 'aws-cdk-lib';
import type { IConstruct } from 'constructs';

/** Records why an AWS Solutions (cdk-nag) finding is accepted, on a construct and everything in it. */
export function acknowledge(scope: IConstruct | IConstruct[], rules: { id: string; reason: string }[]): void {
  for (const s of Array.isArray(scope) ? scope : [scope]) {
    for (const r of rules) Validations.of(s).acknowledge(r);
  }
}
