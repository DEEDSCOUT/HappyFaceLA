import { CAPACITY_POLICY, fullServiceCount } from './capacity-policy.ts';

export interface Participation {
  countMode: 'exact' | 'approximate' | 'unsure';
  children: number | null;
  allServices: 'yes' | 'no' | 'unsure';
  staffingModel: 'multi_skill' | 'dedicated_stations';
}

export interface StaffingPlan {
  children: number;
  minutesPerChild: number;
  stations: number;
  dedicated: boolean;
}

// Every child visits each dedicated station. In the multi-skill model one
// artist provides the complete service combination for a child.
export function staffingPlan(event: Participation & { services: string[] }): StaffingPlan | string {
  const { children, services, countMode, allServices, staffingModel } = event;
  if (countMode === 'unsure' || children === null) return 'unknown_count';
  if (children > CAPACITY_POLICY.maxChildren) return 'large_event';
  const count = fullServiceCount(services);
  if (count === 0 || services.includes('not-sure')) return 'unknown_services';
  const rate = CAPACITY_POLICY.minutesPerChild[count];
  if (!rate) return 'too_many_services';
  if (count > 1 && allServices !== 'yes') return 'mixed_services';

  const dedicated = staffingModel === 'dedicated_stations';
  return {
    children,
    dedicated,
    stations: dedicated ? count : 1,
    minutesPerChild: dedicated ? CAPACITY_POLICY.minutesPerChild[1] : rate,
  };
}

export function capacityAt(plan: StaffingPlan, minutes: number) {
  // Partial minutes left on two different artists cannot serve another child.
  const childrenPerArtist = Math.floor(minutes / plan.minutesPerChild);
  if (childrenPerArtist < 1) return null;
  const artistsPerStation = Math.ceil(plan.children / childrenPerArtist);
  return {
    childrenPerArtist,
    artists: artistsPerStation * plan.stations,
    // A child needs every station. Adding station capacities would double-count.
    capacity: artistsPerStation * childrenPerArtist,
  };
}
