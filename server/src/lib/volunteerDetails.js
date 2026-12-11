import { z } from 'zod';

export const volunteerCategories = [
  { value: 'event', label: 'Event hours' },
  { value: 'coaching', label: 'Coaching hours' },
  { value: 'general', label: 'General hours' },
];
export const volunteerEvents = [
  { value: 'not-alone', label: 'Not Alone' },
  { value: 'tournaments', label: 'Tournaments' },
  { value: 'no-quit-hp', label: 'No Quit HP' },
  { value: 'retreats', label: 'Retreats' },
  { value: 'other', label: 'Other ICF event' },
];

const volunteerDetails = z.object({
  category: z.enum(volunteerCategories.map((option) => option.value)),
  eventType: z.enum(volunteerEvents.map((option) => option.value)),
});

export function readVolunteerDetails(input, projectMinutes) {
  if (projectMinutes === 0) return { success: true, data: null };
  return volunteerDetails.safeParse(input);
}
