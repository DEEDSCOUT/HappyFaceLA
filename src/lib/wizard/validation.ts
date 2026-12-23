import type { WizardAnswers } from './types.ts';
import { isServiceWindow } from '../booking/capacity-engine.ts';

export interface StepValidation {
  valid: boolean;
  errors: string[];
  firstField?: keyof WizardAnswers;
}

function fieldErrors(issues: Partial<Record<keyof WizardAnswers, string>>): StepValidation {
  const errors = Object.values(issues);
  const firstField = Object.keys(issues)[0] as keyof WizardAnswers | undefined;
  return { valid: errors.length === 0, errors, firstField };
}

export function validateStep(step: number, answers: WizardAnswers): StepValidation {
  switch (step) {
    case 1:
      return answers.eventType !== null
        ? { valid: true, errors: [] }
        : fieldErrors({ eventType: 'Please select your event type.' });

    case 2:
      return answers.services.length > 0
        ? { valid: true, errors: [] }
        : fieldErrors({ services: 'Please select at least one service.' });

    case 3: {
      if (answers.kidsCountBucket === null) {
        return fieldErrors({ kidsCountBucket: 'Please select the number of participating children.' });
      }
      const actual = answers.kidsCountActual;
      if (actual !== null && actual !== undefined) {
        // Exact/estimated count entered — whole number, 1–200.
        if (!Number.isInteger(actual) || actual < 1 || actual > 200) {
          return fieldErrors({ kidsCountActual: 'Please enter a whole number of children between 1 and 200.' });
        }
      } else if (answers.kidsCountBucket !== 'not-sure') {
        // Numeric ranges must include an exact or best-estimate count. The
        // separate "not sure" option is the explicit needs-confirmation path.
        return fieldErrors({ kidsCountActual: 'Please enter the exact child count or your best estimate, or choose Not sure yet.' });
      }
      return { valid: true, errors: [] };
    }

    case 4:
      return answers.designStyle !== null
        ? { valid: true, errors: [] }
        : fieldErrors({ designStyle: 'Please select a design style.' });

    case 5: {
      const duration = answers.selectedDurationOption;
      if (duration === 'long') {
        return fieldErrors({ selectedDurationOption: 'Choose the number of hours or select “Not sure yet”.' });
      }
      return isServiceWindow(duration) || duration === 'undecided' || duration === 'over-8'
        ? { valid: true, errors: [] }
        : fieldErrors({ selectedDurationOption: 'Please select your service window.' });
    }

    case 6: {
      const issues: Partial<Record<keyof WizardAnswers, string>> = {};
      if (!answers.eventDate) issues.eventDate = 'Please enter your preferred event date.';
      if (!answers.eventTime) {
        issues.eventTime = 'Please enter your preferred start time.';
      } else if (!isValidPartyStartTime(answers.eventTime)) {
        issues.eventTime = 'Please choose a valid party start time.';
      }
      if (!answers.eventCity.trim()) issues.eventCity = 'Please enter your event city or neighborhood.';
      return fieldErrors(issues);
    }

    case 7:
      return { valid: true, errors: [] }; // recommendation screen — no input required

    case 8: {
      const issues: Partial<Record<keyof WizardAnswers, string>> = {};
      if (!answers.firstName.trim()) issues.firstName = 'First name is required.';
      if (!answers.lastName.trim()) issues.lastName = 'Last name is required.';
      if (!answers.email.trim()) issues.email = 'Email address is required.';
      else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(answers.email))
        issues.email = 'Please enter a valid email address.';
      if (!answers.preferredContactMethod) {
        issues.preferredContactMethod = 'Please choose your preferred contact method.';
      }
      if (answers.preferredContactMethod === 'text') {
        const phone = answers.phone.trim();
        if (!phone) issues.phone = 'Enter a phone number so we can text you.';
        else if (!/^\+?[\d(). -]+$/.test(phone) || !/^\d{7,15}$/.test(phone.replace(/\D/g, ''))) {
          issues.phone = 'Please check the phone number, including the area code.';
        }
      } else if (answers.preferredContactMethod === 'phone' && !answers.phone.trim()) {
        // Retain validation for older clients that still submit this value.
        issues.phone = 'Enter a phone number for your preferred contact method.';
      }
      return fieldErrors(issues);
    }

    default:
      return { valid: true, errors: [] };
  }
}

function isValidPartyStartTime(value: string): boolean {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return false;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  return minutes >= 6 * 60 && minutes <= 23 * 60;
}

export function isDateInPast(dateStr: string): boolean {
  if (!dateStr) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const selected = new Date(dateStr + 'T00:00:00');
  return selected < today;
}
