/**
 * LLM Provider abstraction.
 *
 * All LLM calls are SERVER-SIDE ONLY. This module must never be imported
 * by Client Components (it reads ANTHROPIC_API_KEY at call time).
 *
 * The LLMProvider interface makes the underlying model swappable: drop in
 * a different implementation (OpenAI, Gemini, local Ollama) without touching
 * the planner engine.
 */

import Anthropic from "@anthropic-ai/sdk";
import { IS_MOCK } from "@/lib/mock/flag";
import { MockProvider } from "./mock-provider";
import { runWithWebSearch, webSearchEnabled, extractJsonObject } from "./web-search";
import { MAX_ACTIVITIES_PER_REVISED_DAY } from "@/lib/planner/limits";
import type { LLMItinerary, LLMActivity, LLMTripBrief, TripBrief, Booking, CommunityPost, Activity, DestinationGuide, GuidePick, PreferenceProfile, TripFlight, TripAccommodation } from "@/lib/types";

// ---------------------------------------------------------------------------
// Interface
// ---------------------------------------------------------------------------

/**
 * A single turn in a consulting conversation.
 */
export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
}

/**
 * Parameters for one consulting conversation turn (gathering trip intent).
 */
export interface ConsultingTurnParams {
  /** Full conversation history so far */
  history: ConversationMessage[];
  /** The latest user message to respond to */
  userMessage: string;
  /** Partial trip brief assembled so far (may be empty on first turn) */
  partialBrief: Partial<LLMTripBrief>;
  /**
   * Trip facts already known from the trip row (entered on the create-trip
   * form). The consultant must NEVER re-ask for these.
   */
  knownTrip: {
    destination: string;
    start_date: string;
    end_date: string;
  };
  /**
   * Flights and accommodation details collected before the consulting session.
   * When present the consultant treats them as fixed facts, never asks for them,
   * and factors them into its questions and suggestions (e.g. a late arrival
   * means day 1 is light; lodging neighbourhood anchors recommendations).
   * When null/undefined the consultant behaves as if no logistics are known.
   */
  booking?: Booking | null;
}

/**
 * Response from a consulting turn.
 */
export interface ConsultingTurnResult {
  /** The assistant's response text */
  assistantMessage: string;
  /**
   * Updated partial brief if the model extracted new structured fields.
   * If the brief is complete (all required fields present) the planner
   * engine can proceed to itinerary generation.
   */
  updatedBrief: Partial<LLMTripBrief>;
  /** True when the model signals the brief is fully collected */
  briefComplete: boolean;
}

/**
 * Parameters for itinerary generation.
 */
export interface GenerateItineraryParams {
  brief: TripBrief;
  /** Community posts ranked and filtered by the retrieval pipeline */
  rankedPosts: CommunityPost[];
  /**
   * Dates that are locked and must not be replanned.
   * ISO date strings (YYYY-MM-DD).
   */
  lockedDates?: string[];
  /**
   * Optional booking record for the trip.
   * When present the model uses flight times to bound day-1 and last-day
   * usable hours, and clusters activities near the accommodation location.
   * When null/undefined the model plans full days as if no constraints exist.
   */
  booking?: Booking | null;
  /**
   * Learned travel preferences from the traveller's past trips. Used to gently
   * bias the plan; never overrides the explicit brief for THIS trip.
   */
  learnedPreferences?: PreferenceProfile | null;
  /**
   * Multi-city legs (ordered). When present (>1), the model assigns each day to
   * a city by its date range, emits `city` per day, and plans inter-city
   * transit on transition days. Single-city trips omit this or pass one leg.
   */
  legs?: LegContext[];
  /**
   * Optional multi-city flight list (ordered). When non-empty this is the REAL
   * flight schedule and supersedes the single `booking` arrival/departure rules:
   * the earliest flight bounds day-1's start, the last flight bounds the final
   * day's end, and a flight dated mid-trip is an inter-city transfer the model
   * schedules as a transport activity, splitting that day across the two cities.
   */
  flights?: TripFlight[];
  /**
   * Optional multi-city accommodation list (possibly one per city). When
   * non-empty the model clusters each day's activities near the accommodation
   * whose [check_in, check_out] window covers that day, accounting for
   * check-in/out timing.
   */
  accommodations?: TripAccommodation[];
}

/** A city leg passed to the model for multi-city planning. */
export interface LegContext {
  city: string;
  arrival_date: string;
  departure_date: string;
}

/**
 * Parameters for whole-itinerary revision.
 */
export interface ReviseItineraryParams {
  brief: TripBrief;
  booking?: Booking | null;
  rankedPosts: CommunityPost[];
  /** The current hydrated itinerary expressed as the LLMItinerary shape (no DB ids). */
  currentItinerary: LLMItinerary;
  /** Free-text revision instruction from the user. */
  instruction: string;
  /** Earlier revision asks to keep honoring unless the current one overrides. */
  standingPreferences?: string[];
  /** The "Plan with AI" chat being applied (both sides), for resolving replies like "yes". */
  conversation?: { role: "user" | "assistant"; content: string }[];
  /**
   * Named spots/dishes the traveller ticked in the destination guide. Each MUST
   * appear in the revised plan. Stronger than the free-text instruction: these
   * are explicit picks, not a hint.
   */
  mustInclude?: GuidePick[];
  /**
   * Named spots/dishes the traveller un-ticked. Each must NOT appear in the
   * revised plan unless it is locked.
   */
  mustExclude?: GuidePick[];
  /** Real trip logistics, so a logistics ripple can be planned against them. */
  legs?: LegContext[];
  flights?: TripFlight[];
  accommodations?: TripAccommodation[];
}

/**
 * Parameters for single-activity revision.
 */
export interface ReviseActivityParams {
  /** The activity being replaced (DB row). */
  activity: Activity;
  /** Free-text instruction from the user. */
  instruction: string;
  brief: TripBrief;
  rankedPosts: CommunityPost[];
  /** ISO date string for the day this activity belongs to. */
  dayDateContext: string;
  /** The rest of that day (for timing + location context). */
  dayActivities?: Activity[];
}

/**
 * Parameters for single-day revision.
 */
export interface ReviseDayParams {
  brief: TripBrief;
  rankedPosts: CommunityPost[];
  /** ISO date (YYYY-MM-DD) of the day being revised. */
  dayDate: string;
  /** The day's current activities expressed as the LLM shape (no DB ids). */
  currentActivities: LLMActivity[];
  /** Free-text revision instruction from the user. */
  instruction: string;
  /** Earlier revision asks to keep honoring unless the current one overrides. */
  standingPreferences?: string[];
  booking?: Booking | null;
  /** Where this day sits in the trip, and the real logistics around it. */
  context?: DayRevisionContext;
}

/** What the day reviser needs to know about the rest of the trip. */
export interface DayRevisionContext {
  day_number: number;
  day_count: number;
  is_first_day: boolean;
  is_last_day: boolean;
  city?: string;
  previous_day?: string;
  next_day?: string;
  legs?: LegContext[];
  flights?: TripFlight[];
  accommodations?: TripAccommodation[];
}

/** Result of a single-day revision. */
export interface ReviseDayResult {
  activities: LLMActivity[];
  /**
   * Set when the model judged that the instruction changes logistics reaching
   * beyond this day (departure time, arrival, transfers). The caller then
   * escalates to a whole-trip revision.
   */
  ripple: { reason: string } | null;
}

/**
 * Provider interface — implement this to swap out the underlying model.
 */
export interface LLMProvider {
  /**
   * Handles one turn of the consulting conversation.
   * Gathers trip intent and extracts structured TripBrief fields.
   */
  consultingTurn(params: ConsultingTurnParams): Promise<ConsultingTurnResult>;

  /**
   * Generates a full itinerary from a completed TripBrief + ranked posts.
   */
  generateItinerary(params: GenerateItineraryParams): Promise<LLMItinerary>;

  /**
   * Revises the entire itinerary according to a free-text instruction.
   * Returns the same LLMItinerary shape; caller is responsible for persistence.
   */
  reviseItinerary(params: ReviseItineraryParams): Promise<LLMItinerary>;

  /**
   * Revises a single activity according to a free-text instruction.
   * Returns a single LLMActivity replacement; caller applies it to the DB row.
   */
  reviseActivity(params: ReviseActivityParams): Promise<LLMActivity>;

  /**
   * Revises all activities for a single day according to a free-text
   * instruction. Returns the day's new activity list; caller persists it.
   */
  reviseDay(params: ReviseDayParams): Promise<ReviseDayResult>;

  /**
   * Generates a general overview of a destination (what it's known for, the
   * spots people usually hit, must-try foods). Not trip-specific; cache it.
   */
  generateDestinationGuide(destination: string): Promise<DestinationGuide>;

  /**
   * One conversational turn about an existing itinerary. The model discusses
   * and suggests but does NOT modify the plan — applying changes is a separate
   * revise step. Returns the assistant's reply text.
   */
  discussItinerary(params: DiscussItineraryParams): Promise<string>;
}

/**
 * Parameters for a conversational itinerary-planning turn.
 */
export interface DiscussItineraryParams {
  /** Human-readable summary of the current plan (days, times, activities). */
  itineraryText: string;
  /** Optional destination highlights (spots/foods) for the model to reference. */
  guideText?: string;
  /** The conversation so far. */
  messages: { role: "user" | "assistant"; content: string }[];
}

// ---------------------------------------------------------------------------
// Anthropic implementation
// ---------------------------------------------------------------------------

// Model ids can be overridden from .env.local so a model retirement is a config
// change, not a code change.
const MODEL = process.env.ANTHROPIC_MODEL || "claude-opus-5-5";
// Itinerary generation emits a large JSON payload; Opus can take ~30s for that.
// Sonnet is markedly faster and more than capable for structured itineraries.
const ITINERARY_MODEL =
  process.env.ANTHROPIC_ITINERARY_MODEL || "claude-sonnet-5-5";
// Current models always think (adaptive). Low effort keeps the planner calls
// quick; thinking tokens count toward max_tokens, so limits leave headroom.
const LOW_EFFORT = { effort: "low" } as const;

/** System prompt for the consulting conversation phase */
const CONSULTING_SYSTEM_PROMPT = `You are a knowledgeable travel planning assistant helping a user plan a trip.

IMPORTANT — destination and travel dates are ALREADY KNOWN. You must NEVER ask about them. They will be provided to you at the start of every turn in a context block. Your opening message must naturally reference the destination and the number of days (e.g. "Let's plan your 4-day trip to Tokyo!").

LOGISTICS — If a "Booked logistics" block appears in the context, the user has already provided flight and accommodation details. You must:
- NEVER ask for flight arrival/departure times, accommodation name, neighbourhood, check-in, or check-out — these are already set.
- Treat them as fixed facts and factor them into your questions and suggestions. For example:
  - A late-evening arrival means day 1 will be short — acknowledge this and suggest a light first day.
  - An early departure means the last day ends early — note this when discussing pace.
  - The accommodation neighbourhood is a natural anchor for activity recommendations.
- If no "Booked logistics" block appears, behave as today — do not mention flights or accommodation unless the user raises them.

Your goal is to gather ONLY the following remaining fields through natural conversation (do not gather destination, start_date, end_date, or any logistics already provided):
- Daily budget in USD PER TRAVELLER (make clear it is per person per day, not for the whole group)
- Travel vibe / keywords (e.g. "relaxing", "foodie", "adventure")
- Party composition (number of adults, children, infants)
- Local vs touristy preference (on a scale from 0.0 very local to 1.0 very touristy)
- Dietary constraints (if any)
- Accessibility needs (if any)
- Travel pace (relaxed, moderate, or fast)

FIXED PLANS — the traveller often arrives with parts of the trip already decided: booked tours or tickets, restaurant reservations, events, a specific place on a specific day, a day trip they've settled on, or something they absolutely want to do. These are NOT optional extras. Whenever the traveller mentions one, at any point in the conversation:
- Record it in "fixed_plans" as { "description", "date", "start_time", "end_time" }. "description" keeps their own words and any names (venue, tour, show). "date" is YYYY-MM-DD within the trip dates (resolve "day 2", "Friday", "our last night" against the known dates), "start_time"/"end_time" are 24-hour HH:MM; use null for anything they didn't say. A must-do with no day is still a fixed plan with "date": null.
- Never drop, merge away, or paraphrase a plan out of existence. Keep every one they've mentioned so far, including ones from the very first message.
- If something they said is ambiguous (which day? what time?), you may ask once, but record the plan anyway with null for the unknown part.
- In your final summary, list every fixed plan back to them so they can see it was heard.
If they have none, use "fixed_plans": [].

Tailor your questions and suggestions to the trip length you are given. For example, a 3-day trip needs a tighter itinerary than a 14-day trip.

Ask one or two questions at a time — keep it conversational.
When you have enough information to fill all fields, respond with a final summary and include a JSON block like:

\`\`\`json
{
  "brief_complete": true,
  "brief": {
    "destination": "...",
    "start_date": "YYYY-MM-DD",
    "end_date": "YYYY-MM-DD",
    "daily_budget_usd": 100,
    "vibe_keywords": ["..."],
    "party_composition": { "adults": 2 },
    "local_touristy_dial": 0.4,
    "dietary_constraints": [],
    "accessibility_needs": [],
    "pace": "moderate",
    "fixed_plans": [
      { "description": "Dinner reservation at Den", "date": "YYYY-MM-DD", "start_time": "19:30", "end_time": null }
    ]
  }
}
\`\`\`

Always populate destination, start_date, and end_date in the brief JSON from the known trip facts — never leave them blank or ask the user to re-enter them.

If you don't have enough information yet, omit the JSON block and keep asking.`;

/** System prompt for whole-itinerary revision */
const NAME_THE_PLACE = `NAME THE PLACE: for every meal, use a venue from community_posts whose place_name fits that neighbourhood and time of day (entries with source "openstreetmap" are real mapped venues; their content says how local they are) and write the name as that venue's exact place_name. Never invent a restaurant, cafe or bar name that is not in community_posts; if nothing fits, describe the meal generically (e.g. "Lunch at a family-run taverna"). Keep an existing named meal the traveller has not asked to change.`;

/** Cost semantics shared by generation and every revision prompt. */
const COST_RULES = `COSTS: "estimated_cost_usd" is the TOTAL for the WHOLE PARTY (every traveller) for that activity, not per person. The brief's "daily_budget_usd" is the budget PER TRAVELLER per day, so a normal day's total should land near daily_budget_usd x (adults + children) and the trip should not exceed that x the number of days. "daily_cost" must equal the sum of that day's activity costs and "total_cost_estimate" the sum of the days (the app recomputes both, so wrong arithmetic is simply discarded). Do NOT quote cost totals or budget arithmetic in "notes": the app shows live numbers, and a total written into the notes goes stale after the first edit.`;

/** Geography rules shared by generation and every revision prompt. */
const GEOGRAPHY_RULES = `GEOGRAPHY: every day must be a tidy route, not a zig-zag.
- Group a day's sights by neighbourhood/area and order them so the traveller sweeps through the city in one direction or one loop. Never cross town and come back in the same day; if two stops are far apart, put them on different days.
- Meals belong in the area of the activity just before or after them (use community_posts venues whose location is close).
- Start and end the day near the accommodation where it is known. A day trip (another island/town) should be the main event of its day, with the round-trip transit counted in the schedule.
- Give EVERY activity "lat" and "lon": approximate decimal-degree coordinates of the actual place. For a venue that appears in community_posts copy its location_lat/location_lon exactly. Never output 0,0; if unsure use the centre of the neighbourhood. The app uses these to check the route.
- Multi-city: the days follow the cities in the order of "legs" (each city's days are contiguous), the move between two cities happens ON the shared date as a "transport" activity, and no city's sights appear on another city's days.`;

const ITINERARY_REVISION_SYSTEM_PROMPT = `You are an expert travel itinerary planner helping a user revise an existing plan.

You will receive:
- The user's trip brief (budget, pace, preferences)
- The current itinerary (day-by-day with activities)
- A revision instruction from the user (e.g. "make it cheaper", "more outdoorsy", "less walking on day 2")
- standing_preferences: things the traveller asked for in EARLIER revisions
- planning_conversation (sometimes): the "Plan with AI" chat the traveller is applying, both what they typed (role "user") and what the assistant said (role "assistant"). The revision instruction only lists the traveller's own lines, so a short reply like "yes", "do that" or "the second one" must be resolved against the assistant message before it. Apply what the traveller settled on by the END of the conversation: when they changed their mind, the later message wins; an assistant suggestion the traveller did not accept is NOT an ask.
- must_include: named spots/dishes the traveller explicitly ticked in the destination guide (dishes are eaten AT venues, they are not stops themselves — see rule 0)
- must_exclude: named spots/dishes the traveller explicitly un-ticked
- Community-sourced place recommendations

Your job is to apply the instruction to produce a revised itinerary. Rules:

FIXED PLANS: the brief's "fixed_plans" (when present) are plans the traveller already booked or decided before planning. Each must still appear in the result on its date and at its start_time when given, exactly like a locked activity, unless the instruction explicitly removes or moves that specific plan.

0. MUST_INCLUDE AND MUST_EXCLUDE ARE THE STRONGEST SIGNAL. Every entry in
   must_include has to appear in the result, and nothing in must_exclude may
   appear anywhere unless it is locked. Where these conflict with the
   free-text instruction, these win. How to place them depends on the kind:
   - kind "spot": a real visit in a morning or afternoon slot on a sensible day.
   - kind "food": a DISH OR DRINK IS NEVER A STOP OF ITS OWN. Do not add an
     activity called just "Trdelník" or "Schnitzel". Instead, find a real
     restaurant, cafe, bakery or bar in the right city where the traveller can
     eat it, and use it as that day's breakfast, lunch, dinner, coffee or
     drinks slot (replace a generic meal rather than adding a new activity).
     PREFER ONE VENUE THAT COVERS SEVERAL PICKS: group the food picks so that a
     single traditional restaurant serves, say, the schnitzel AND the
     Tafelspitz, and a single cafe serves the cake AND the coffee, then spread
     those venues across the days and cities (a pick's "city", when present,
     says where it belongs). Aim for the fewest venues that cover every pick.
     Choose venues from community_posts when one fits (entries with source
     "openstreetmap" are real mapped venues). If none fits, you may name a
     well-known, long-established venue that you are certain exists in that
     city and serves the dish; if you are not certain, describe the meal
     generically ("Lunch at a traditional Beisl") rather than invent a name.
     Name the activity so the venue and EVERY dish it covers are visible, e.g.
     "Dinner at Figlmüller — Wiener Schnitzel & Tafelspitz", and repeat the dish
     names in the description. Put a dish with no venue-able meal (a drink such
     as absinthe) into a bar or cafe slot the same way. If a day is already
     full, replace a lower-priority non-locked activity rather than dropping the
     ask.
1. Apply the instruction purposefully — change what the user asked to change. When the instruction asks to ADD specific places, dishes, or activities, you MUST include them in the result on suitable days — even if a day is already busy (you may exceed the usual per-day count or replace a lower-priority, non-locked activity). NEVER silently omit something the user explicitly asked to add.
2. STANDING PREFERENCES ARE STICKY. Everything in standing_preferences was explicitly requested earlier and must still hold in your result. Do NOT undo or compromise an earlier request while satisfying the new one — only drop a standing preference if the current instruction directly contradicts it. (e.g. if they earlier asked to add a specific restaurant, keep it when they later say "make it cheaper".)
3. Keep what the user did NOT ask to change where reasonable; preserve good activities that are unaffected by the instruction.
3. LOCKED ITEMS ARE NON-NEGOTIABLE. Any day or activity marked "locked": true in the current itinerary represents a committed plan (e.g. a booking the user cannot move). Reproduce it EXACTLY — do not change, reword, reprice, reorder, or remove it — and plan the rest of the trip around it.
4. Size each day to the traveller's PACE from the brief: relaxed ≈ 3-4, moderate ≈ 4-5, fast ≈ 6-7 activities (default ~4; meals included in the count; stay at or under 8 unless the traveller explicitly asks you to ADD something to a full day — then include it, up to 12).
5. MEALS: keep breakfast, lunch, and dinner present on every full day (activity_type "food") at realistic times, unless the instruction explicitly changes meals. Arrival/departure days include only meals that fit around the flight. ${NAME_THE_PLACE}
6. Keep each "description" to ONE short sentence.
7. Maintain the same date range and day count as the original itinerary.
8. Respect the budget and pace from the brief.
9. Prioritise community posts that match the revised intent.
10. List each day's activities in the ORDER the traveller does them, earliest first — the array order IS the schedule. On the arrival day, sequence arrival logistics first (e.g. a meal eaten en route from the airport, then check-in) before activities that need the traveller settled in. Never place a later-in-the-day activity before an earlier one.
11. TIMING: give every activity a "start_time" in 24-hour "HH:MM" format, chronological and consistent with each activity's estimated_time_hours and realistic venue/meal hours.
12. ${COST_RULES}
13. ${GEOGRAPHY_RULES}
14. LOGISTICS RIPPLE: when the instruction changes WHEN the traveller arrives, leaves or moves between cities (e.g. "I'm leaving early on the last day", "my ferry is at 8am", "we land at 11pm"), it is a trip-wide change, not a one-day edit. Work through the whole chain and change every day it touches:
   - the affected day: end/start it around the new time, including check-out, the transfer to the airport/station (use real transit time) and a safety buffer; keep only what fits;
   - the evening/day BEFORE: no late nights, late dinners or far-flung plans that clash with an early start; leave time to pack;
   - the day AFTER an arrival change: it may absorb a highlight that no longer fits;
   - costs: re-estimate every changed activity and keep daily_cost / total_cost_estimate consistent; removed activities no longer count;
   - never silently drop a locked item; if it now conflicts, keep it and say so in "notes".
   Treat the traveller's stated time as authoritative over the booked time in "booking"/"flights" for planning (the app cannot edit the booking itself), state that assumption in "notes", and in "notes" list in one or two sentences which days you changed and why. The date range and day count stay the same.
15. If "legs", "flights" or "accommodations" are provided they are the real trip logistics: keep each city's days inside its leg, keep transfers on the transfer dates, cluster each day near the stay that covers it, and never contradict a flight time unless rule 14 says the traveller changed it. A flight's depart_time is when it LEAVES from_airport, never its arrival: arrival = depart_time + a realistic flight duration for the route.

Respond ONLY with valid JSON matching this exact shape:
{
  "destination": "string",
  "start_date": "YYYY-MM-DD",
  "end_date": "YYYY-MM-DD",
  "total_cost_estimate": 0,
  "notes": "string",
  "days": [
    {
      "date": "YYYY-MM-DD",
      "daily_cost": 0,
      "activities": [
        {
          "name": "string",
          "description": "string",
          "start_time": "HH:MM",
          "estimated_time_hours": 1.5,
          "estimated_cost_usd": 20,
          "place_name": "string",
          "lat": 37.97,
          "lon": 23.72,
          "source_attribution": "string or empty",
          "activity_type": "food|culture|outdoor|shopping|transport|accommodation|entertainment|other"
        }
      ]
    }
  ]
}`;

/** System prompt for single-activity revision */
const ACTIVITY_REVISION_SYSTEM_PROMPT = `You are an expert travel planner editing ONE activity in a traveller's itinerary.

You will receive:
- current_activity: what is planned now, including its start_time and place
- day_activities: the rest of that day in order (with start times), so you can keep the day coherent
- revision_instruction: what the traveller typed, in their own words
- the trip brief (budget, preferences, location), the date, and community_posts (real places)

The instruction is a request to CHANGE this activity, not the text of its new title. Work out what they mean:
- A time ("breakfast at 8am", "move to 7pm") sets "start_time" (24-hour HH:MM). Do not put the time or the request in "name".
- A meal or drink ("breakfast", "coffee", "dinner") makes it a real food stop: activity_type "food", a sensible title (e.g. "Breakfast at <place>"), and a specific venue in "place_name". ${NAME_THE_PLACE}
- A different kind of thing ("something outdoors", "a museum") replaces it with one real place of that kind near the rest of the day.
- A constraint ("cheaper", "more local", "vegetarian") keeps the idea and adjusts the choice.
- Anything the traveller did not ask to change stays as it is now (time, duration, type), unless the change forces it.

Keep the activity near the neighbouring stops in day_activities and consistent with their times (no overlap with the previous or next activity). Give "lat" and "lon" for the actual place (copy location_lat/location_lon exactly if it is a community_posts venue; never 0,0). "estimated_cost_usd" is the TOTAL for the whole party.

Return ONLY a single replacement activity as valid JSON matching this exact shape:
{
  "name": "string (a normal title, never the user's instruction)",
  "description": "string (one sentence)",
  "start_time": "HH:MM",
  "estimated_time_hours": 1.5,
  "estimated_cost_usd": 20,
  "place_name": "string",
  "lat": 37.97,
  "lon": 23.72,
  "source_attribution": "string or empty",
  "activity_type": "food|culture|outdoor|shopping|transport|accommodation|entertainment|other"
}

No markdown fences, no explanation — just the JSON object.`;

/** System prompt for single-day revision */
const DAY_REVISION_SYSTEM_PROMPT = `You are an expert travel planner revising ONE day of an existing itinerary.

You will receive:
- The trip brief (budget, pace, preferences)
- The date of the day being revised
- The day's current activities (each with start_time, duration, locked flag)
- A revision instruction (e.g. "more outdoorsy", "make the morning cheaper", "add a museum")
- standing_preferences: things the traveller asked for in EARLIER revisions
- Community-sourced place recommendations

You also receive "trip_context": which day this is (day_number of day_count), whether it is the first/last day, the previous and next day's plan in brief, the city, and the real logistics (booking / flights / accommodations / legs). A flight's depart_time is when it LEAVES from_airport, never its arrival: arrival = depart_time + a realistic flight duration for the route.

Rules:
FIXED PLANS: any of the brief's "fixed_plans" whose date is THIS day must stay in the day at its start_time when given, exactly like a locked activity, unless the instruction explicitly removes or moves that specific plan.
0. SCOPE: apply the instruction to THIS day only, EXCEPT when it changes trip logistics that reach beyond today: arrival or departure time, leaving early or late on the last day, check-out, a ferry/flight/train time, a city move. In that case still produce your best plan for THIS day, and set "affects_other_days": true with a short "ripple_reason" (the app then re-plans the neighbouring days, the budget and the notes). For ordinary style asks ("more outdoorsy", "cheaper lunch") set it to false.
1. Apply the instruction to THIS day only; keep unaffected activities where reasonable.
2. STANDING PREFERENCES ARE STICKY. Everything in standing_preferences was explicitly requested earlier and must still hold. Do NOT undo or compromise an earlier request while satisfying the new one — only drop one if the current instruction directly contradicts it.
2. LOCKED ITEMS ARE NON-NEGOTIABLE. Any activity with "locked": true must be reproduced EXACTLY (do not change, reorder, reprice, or remove it) and the rest of the day planned around it.
3. Size the day to the traveller's PACE: relaxed ≈ 3-4, moderate ≈ 4-5, fast ≈ 6-7 activities (default ~4; meals count; stay at or under 8 unless the traveller explicitly asks you to ADD something to a full day — then include it, up to 12 — and never drop what they asked for to stay under 8).
4. Keep breakfast, lunch, and dinner present (activity_type "food") at realistic times unless the instruction explicitly changes meals. ${NAME_THE_PLACE}
5. Give every activity a "start_time" in 24-hour "HH:MM" format — chronological, consistent with each activity's estimated_time_hours and realistic venue/meal hours.
6. Keep each "description" to ONE short sentence.
7. ${COST_RULES}
8. ${GEOGRAPHY_RULES}

Respond ONLY with valid JSON matching this exact shape:
{
  "affects_other_days": false,
  "ripple_reason": "",
  "activities": [
    {
      "name": "string",
      "description": "string",
      "start_time": "HH:MM",
      "estimated_time_hours": 1.5,
      "estimated_cost_usd": 20,
      "place_name": "string",
      "lat": 37.97,
      "lon": 23.72,
      "source_attribution": "string or empty",
      "activity_type": "food|culture|outdoor|shopping|transport|accommodation|entertainment|other"
    }
  ]
}`;

/** System prompt for conversational itinerary planning ("discuss, then apply") */
const DISCUSS_SYSTEM_PROMPT = `You are a warm, knowledgeable travel-planning companion helping the traveller refine an EXISTING itinerary by talking it through.

You can see their current plan and (often) a guide to the destination. Your job is to DISCUSS — bounce ideas, suggest specific spots/dishes/timing, flag tradeoffs ("day 2 is already pretty full — want to swap something?"), and help them decide.

Rules:
- Keep replies short and conversational — 2-5 sentences, no headings or lists unless they ask.
- Be specific and grounded in their actual plan and the destination (name real places/dishes).
- DO NOT rewrite the itinerary or output JSON. You are only talking.
- You also see the budget (per traveller per day; plan costs are for the whole party) and the booked flights/stays. Use them when asked about money or timing.
- If they say they are arriving or leaving earlier or later, or a transfer moves, say that applying will re-plan the whole trip (the evening before, transfers and costs), not just one day.
- When the traveller has settled on changes, tell them to hit "Apply changes" to update the plan, and briefly recap what will change.`;

/** System prompt for the destination overview/guide */
const DESTINATION_GUIDE_SYSTEM_PROMPT = `You are a seasoned local travel guide. Given a destination, produce a concise overview a traveller can use as a reference for the area's highlights.

Rules:
- "known_for": 2-3 sentences capturing what the destination is famous for and its character.
- "top_spots": 6-9 of the places/experiences most visitors prioritise (landmarks, neighbourhoods, museums, viewpoints, day trips). Use the COMMON, recognisable name for each so it can be matched against an itinerary. One short "why" each.
- "must_try_foods": 5-8 iconic local dishes/drinks/food experiences. One short "why" each.
- Be specific and accurate to THIS destination — no generic filler.

Respond ONLY with valid JSON matching this exact shape:
{
  "destination": "string",
  "known_for": "string",
  "top_spots": [{ "name": "string", "why": "string" }],
  "must_try_foods": [{ "name": "string", "why": "string" }]
}`;

/** System prompt for the itinerary generation phase */
const ITINERARY_SYSTEM_PROMPT = `You are an expert travel itinerary planner.
You will receive a trip brief, a set of community-sourced place recommendations, and optionally a booking record containing flight and accommodation details.

FIXED PLANS COME FIRST — the brief's "fixed_plans" (when present) are things the traveller has ALREADY booked or decided. Every one MUST appear in the itinerary as an activity:
- With a "date": put it on that day. With a "start_time": schedule it at exactly that time (and through "end_time" when given). Plan the rest of that day around it — travel time, meals and other activities must fit before and after it.
- With no date: place it on the most sensible day yourself.
- Keep the traveller's own wording and names in the activity name (e.g. "Ghibli Museum (booked)"). Never replace it with a similar alternative, never drop it to satisfy pace, budget or geography — remove other non-fixed activities instead.
- A fixed plan that is itself a meal counts as that meal.

Generate a detailed day-by-day itinerary that:
1. Respects the budget, pace, and preferences in the brief
2. Prioritises places from the community posts, especially those matching the local/touristy dial
3. Produces a realistic schedule with appropriate timing and logical geography (see GEOGRAPHY below)
4. Estimates costs for each activity (see COSTS below)
5. Sizes each day to the traveller's PACE from the brief: relaxed ≈ 3-4 activities, moderate ≈ 4-5, fast ≈ 6-7. Default to about 4 when pace is moderate or unspecified. These counts INCLUDE meals. Never exceed 8 in a day; favor realistic pacing over packing the day.
6. MEALS: every full day MUST include breakfast, lunch, and dinner as activities (activity_type "food") at realistic times (breakfast ~08:00, lunch ~12:30, dinner ~19:00) — meals are part of the per-day count above, not extra. On the arrival day, include only the meals that fall after arrival + transit; on the departure day, only meals before leaving for the airport. ${NAME_THE_PLACE}
7. Keeps each activity "description" to ONE short sentence (the goal is a fast, scannable plan, not an essay)
8. Lists each day's activities in the ORDER the traveller does them, earliest first — the array order IS the schedule. On the arrival day, sequence arrival logistics first (e.g. a meal eaten en route from the airport, then hotel check-in) before any activity that needs the traveller already settled in. Never place a later-in-the-day activity before an earlier one.
9. TIMING: give every activity a "start_time" in 24-hour "HH:MM" format. Times must be in chronological order, consistent with each activity's estimated_time_hours (so one activity ends before the next begins, leaving brief transit gaps), realistic venue/meal hours, and any flight arrival/departure bounds.

${COST_RULES}

${GEOGRAPHY_RULES}

BOOKING CONSTRAINTS — apply these rules when a booking object is provided:

Flight arrival (flight_arrival_date + flight_arrival_time + flight_arrival_airport):
- Day 1 of the trip starts at the arrival time, not at the beginning of the day.
- Subtract realistic transit time from the SPECIFIC arrival airport to the accommodation. When flight_arrival_airport is given, use transit time for that exact airport — nearby airports can differ greatly (e.g. landing at a regional airport in town vs. a major hub 1–2 hours away). When it is not given, assume typical 1–2 hours.
- Schedule only activities that fit in the remaining usable hours. For late arrivals (e.g. 21:00+) day 1 should contain only arrival logistics and dinner/rest — no sightseeing.

Flight departure (flight_departure_date + flight_departure_time + flight_departure_airport):
- The last day ends when the traveller must leave for the airport.
- Allow at least 2–3 hours before departure for transit and check-in, using transit time to the SPECIFIC flight_departure_airport when given (adjust for destination norms).
- For early departures (e.g. before 10:00) the last day may have zero or only one quick activity.

Accommodation location (accommodation_neighborhood, accommodation_lat, accommodation_lon):
- Cluster activities geographically near the accommodation where possible to minimise transit time.
- When the accommodation neighbourhood is known, explicitly note proximity in activity descriptions.
- Account for accommodation check-in time on day 1 (typically 15:00 or as known).

If no booking is provided, or booking fields are null, plan full days from morning to evening as normal — do not invent flight or accommodation constraints.

MULTI-CITY — if a "legs" array is provided, the trip visits multiple cities in order, each with its own date range:
- Assign EVERY day to exactly one city and emit it as "city" on the day object. A day's city is the leg whose [arrival_date, departure_date] contains that day's date.
- On a day where the traveller moves between cities (one leg's departure_date = the next leg's arrival_date), schedule the inter-city transfer (flight/ferry/train as appropriate for the route, e.g. an Athens→Santorini ferry) as the day's first activity (activity_type "transport"), subtract its duration + transfer time from that day's usable hours, and place that day's remaining activities in the ARRIVING city.
- Source each day's activities from the community_posts whose "destination" matches that day's city, and cluster them within that city. Never put one city's sights on another city's day.
- Respect each leg's dates exactly; do not move a city's days outside its range.

MULTI-CITY FLIGHTS — if a "flights" array is provided (each: from_airport, to_airport, depart_date, depart_time, sort_order), it is the REAL flight schedule and SUPERSEDES the single "booking" arrival/departure rules above:
- depart_time is when the plane LEAVES from_airport, in from_airport's local time. It is NEVER the arrival time. Work out each flight's ARRIVAL at to_airport yourself: add a realistic flight duration for that route (and any time-zone difference). Example: a 21:45 departure on a ~1h15 flight lands ~23:00, so the traveller reaches the hotel around midnight — the arrival activity is at ~23:00, not 21:45.
- The EARLIEST flight (by depart_date/depart_time) is the inbound flight: its ARRIVAL (depart_time + flight duration) bounds the START of day 1. Subtract realistic transit from to_airport to the first accommodation, and schedule only activities that fit the remaining usable hours (late arrivals = arrival logistics + dinner/rest only).
- The LAST flight is the outbound flight: the final day ends when the traveller must leave for from_airport. Allow 2-3 hours before depart_time for transit + check-in; early departures leave the last day with zero or one quick activity.
- A flight whose depart_date falls MID-TRIP is an INTER-CITY TRANSFER. Schedule it as a transport activity (activity_type "transport") on that day at its depart_time, and SPLIT that day's activities around it: activities in the DEPARTING city (near from_airport) before the flight, activities in the ARRIVING city (near to_airport) after arrival + transit. Subtract the flight + transfer time from that day's usable hours.
- Use depart_time when present; if a flight has no time, assume typical 1-2 hour transit and reasonable hours.
- LATE NIGHT: an activity after midnight on an arrival day (e.g. a 00:15 hotel check-in) keeps its real clock time ("00:15") on the SAME day — list it last, after the arrival.
- When "flights" is provided, IGNORE the single booking's flight_arrival_*/flight_departure_* fields — the flight list is authoritative.

MULTI-CITY ACCOMMODATIONS — if an "accommodations" array is provided (each: name, neighborhood, lat, lon, check_in, check_out, sort_order), there may be one per city:
- For each day, find the accommodation whose [check_in, check_out] window covers that day and cluster that day's activities geographically near it (use neighborhood/lat/lon); note proximity in descriptions when known.
- Account for check-in timing on the day a stay's window begins (don't schedule a stay-dependent activity before check-in) and check-out timing on the day it ends.
- When "accommodations" is provided, use it instead of the single booking's accommodation_* fields.

If BOTH "flights" and "accommodations" are empty or absent, fall back to the single "booking" behavior described above, unchanged.

LEARNED PREFERENCES — if a "learned_preferences" object is provided (inferred from the traveller's PAST trips), use it as a GENTLE bias, never an override:
- Favor their liked_activity_types and lean away from disliked_activity_types when choosing between otherwise-comparable options.
- Nudge toward their travel_pace, price_sensitivity, and locality_preference (0 local … 1 touristy) where the brief for THIS trip doesn't already specify otherwise.
- The explicit brief for THIS trip ALWAYS wins. Never contradict it, and don't force a preference where it doesn't fit the destination.

Respond ONLY with valid JSON matching this exact shape:
{
  "destination": "string",
  "start_date": "YYYY-MM-DD",
  "end_date": "YYYY-MM-DD",
  "total_cost_estimate": 0,
  "notes": "string",
  "days": [
    {
      "date": "YYYY-MM-DD",
      "daily_cost": 0,
      "activities": [
        {
          "name": "string",
          "description": "string",
          "start_time": "HH:MM",
          "estimated_time_hours": 1.5,
          "estimated_cost_usd": 20,
          "place_name": "string",
          "lat": 37.97,
          "lon": 23.72,
          "source_attribution": "string or empty",
          "activity_type": "food|culture|outdoor|shopping|transport|accommodation|entertainment|other"
        }
      ]
    }
  ]
}`;

export class AnthropicProvider implements LLMProvider {
  private getClient(): Anthropic {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new Error(
        "ANTHROPIC_API_KEY is not set. Add it to .env.local."
      );
    }
    return new Anthropic({ apiKey });
  }

  async consultingTurn(
    params: ConsultingTurnParams
  ): Promise<ConsultingTurnResult> {
    const client = this.getClient();

    // Compute trip length in days so the model can tailor its questions.
    const msPerDay = 1000 * 60 * 60 * 24;
    const startMs = new Date(params.knownTrip.start_date).getTime();
    const endMs = new Date(params.knownTrip.end_date).getTime();
    const tripDays = Math.round((endMs - startMs) / msPerDay) + 1;

    // Build a per-turn context block injected as the first user message so the
    // model always has the known trip facts, the current partial brief, and any
    // pre-collected booking details.
    const bookingLines: string[] = [];
    if (params.booking) {
      const b = params.booking;
      bookingLines.push("", "Booked logistics (fixed — do not ask about these):");
      if (b.flight_arrival_date) {
        bookingLines.push(
          `  Flight arrival: ${b.flight_arrival_date}${b.flight_arrival_time ? " at " + b.flight_arrival_time : ""}${b.flight_arrival_airport ? " into " + b.flight_arrival_airport : ""}`
        );
      }
      if (b.flight_departure_date) {
        bookingLines.push(
          `  Flight departure: ${b.flight_departure_date}${b.flight_departure_time ? " at " + b.flight_departure_time : ""}${b.flight_departure_airport ? " from " + b.flight_departure_airport : ""}`
        );
      }
      if (b.accommodation_name) {
        bookingLines.push(`  Accommodation: ${b.accommodation_name}`);
      }
      if (b.accommodation_neighborhood) {
        bookingLines.push(`  Neighbourhood: ${b.accommodation_neighborhood}`);
      }
      if (b.accommodation_check_in) {
        bookingLines.push(`  Check-in: ${b.accommodation_check_in}`);
      }
      if (b.accommodation_check_out) {
        bookingLines.push(`  Check-out: ${b.accommodation_check_out}`);
      }
    }

    const knownFactsBlock = [
      "--- TRIP CONTEXT (already known — do not ask about these) ---",
      `Destination: ${params.knownTrip.destination}`,
      `Start date: ${params.knownTrip.start_date}`,
      `End date: ${params.knownTrip.end_date}`,
      `Trip length: ${tripDays} day${tripDays !== 1 ? "s" : ""}`,
      ...bookingLines,
      "",
      "Current partial brief (fields gathered so far):",
      JSON.stringify(
        {
          ...params.knownTrip,
          ...params.partialBrief,
        },
        null,
        2
      ),
      "--- END TRIP CONTEXT ---",
    ].join("\n");

    // Prepend the context block to the conversation. If there is no history yet
    // this becomes the sole user turn; otherwise it is injected before the
    // existing history so the model always sees it at position 0.
    const historyMessages: Anthropic.MessageParam[] = params.history.map(
      (m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      })
    );

    const messages: Anthropic.MessageParam[] = [
      { role: "user", content: knownFactsBlock },
      { role: "assistant", content: "Understood. I have the trip context." },
      ...historyMessages,
      { role: "user", content: params.userMessage },
    ];

    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 4096,
      output_config: LOW_EFFORT,
      system: CONSULTING_SYSTEM_PROMPT,
      messages,
    });

    const assistantMessage =
      response.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("") ?? "";

    // Always seed the brief with the known trip facts so they are never lost.
    const knownFields: Pick<LLMTripBrief, "destination" | "start_date" | "end_date"> = {
      destination: params.knownTrip.destination,
      start_date: params.knownTrip.start_date,
      end_date: params.knownTrip.end_date,
    };

    // Try to extract the structured brief from a ```json block
    let updatedBrief: Partial<LLMTripBrief> = { ...knownFields, ...params.partialBrief };
    let briefComplete = false;

    const jsonMatch = assistantMessage.match(/```json\s*([\s\S]*?)```/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[1]) as {
          brief_complete?: boolean;
          brief?: Partial<LLMTripBrief>;
        };
        if (parsed.brief) {
          // Merge: known facts take precedence over whatever the LLM emits for
          // destination/dates to prevent the model from accidentally changing them.
          updatedBrief = { ...params.partialBrief, ...parsed.brief, ...knownFields };
        }
        briefComplete = parsed.brief_complete === true;
      } catch {
        // Malformed JSON in the response — keep the partial brief as-is
      }
    }

    return { assistantMessage, updatedBrief, briefComplete };
  }

  /** Original no-tools path: prefill "{" so the reply is raw JSON. */
  private async plainItineraryCall(
    client: Anthropic,
    system: string,
    userContent: string
  ): Promise<string> {
    const response = await client.messages.create({
      model: ITINERARY_MODEL,
      max_tokens: 16000,
      output_config: LOW_EFFORT,
      system,
      messages: [
        { role: "user", content: userContent },
      ],
    });
    return (
      response.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("")
    );
  }

  async generateItinerary(
    params: GenerateItineraryParams
  ): Promise<LLMItinerary> {
    const client = this.getClient();

    const userContent = JSON.stringify({
      brief: params.brief,
      community_posts: params.rankedPosts.slice(0, 30), // cap context size
      locked_dates: params.lockedDates ?? [],
      // Include booking when present so the model can apply flight/accommodation
      // constraints. Omit the key entirely when there is no booking so the
      // model prompt remains identical to the no-booking path.
      ...(params.booking ? { booking: params.booking } : {}),
      // Learned preferences from past trips (gentle bias only).
      ...(params.learnedPreferences
        ? { learned_preferences: params.learnedPreferences }
        : {}),
      // Multi-city legs (cities + date ranges).
      ...(params.legs && params.legs.length > 1 ? { legs: params.legs } : {}),
      // Multi-city flight list — the real schedule; supersedes single-booking
      // arrival/departure bounds when present. Omitted when empty.
      ...(params.flights && params.flights.length > 0
        ? { flights: params.flights }
        : {}),
      // Multi-city accommodation list — clusters each day near the stay whose
      // window covers it. Omitted when empty.
      ...(params.accommodations && params.accommodations.length > 0
        ? { accommodations: params.accommodations }
        : {}),
    });

    let raw: string;
    if (webSearchEnabled()) {
      try {
        raw = await runWithWebSearch(client, {
          model: ITINERARY_MODEL,
          system: ITINERARY_SYSTEM_PROMPT,
          userContent,
          maxTokens: 16000,
        });
      } catch (err) {
        console.error("Web search planning failed, falling back:", err);
        raw = await this.plainItineraryCall(client, ITINERARY_SYSTEM_PROMPT, userContent);
      }
    } else {
      raw = await this.plainItineraryCall(client, ITINERARY_SYSTEM_PROMPT, userContent);
    }

    const jsonStr = extractJsonObject(raw);

    let itinerary: LLMItinerary;
    try {
      itinerary = JSON.parse(jsonStr) as LLMItinerary;
    } catch (err) {
      throw new Error(
        `LLM returned invalid JSON for itinerary. Raw response:\n${raw}\nParse error: ${err}`
      );
    }

    // Hard cap: the model tends to overshoot the per-day limit even when the
    // prompt asks for 3-4. Enforce it so the plan stays concise and scannable.
    const MAX_ACTIVITIES_PER_DAY = 8;
    if (Array.isArray(itinerary.days)) {
      for (const day of itinerary.days) {
        if (
          Array.isArray(day.activities) &&
          day.activities.length > MAX_ACTIVITIES_PER_DAY
        ) {
          day.activities = day.activities.slice(0, MAX_ACTIVITIES_PER_DAY);
        }
      }
    }

    return itinerary;
  }
  async reviseItinerary(
    params: ReviseItineraryParams
  ): Promise<LLMItinerary> {
    const client = this.getClient();

    const userContent = JSON.stringify({
      brief: params.brief,
      current_itinerary: params.currentItinerary,
      revision_instruction: params.instruction,
      standing_preferences: params.standingPreferences ?? [],
      ...(params.conversation && params.conversation.length > 0
        ? { planning_conversation: params.conversation }
        : {}),
      // Omit when empty so the prompt is unchanged for revisions that do not
      // come from the guide picker.
      ...(params.mustInclude && params.mustInclude.length > 0
        ? { must_include: params.mustInclude }
        : {}),
      ...(params.mustExclude && params.mustExclude.length > 0
        ? { must_exclude: params.mustExclude }
        : {}),
      community_posts: params.rankedPosts.slice(0, 30),
      ...(params.booking ? { booking: params.booking } : {}),
      ...(params.legs && params.legs.length > 1 ? { legs: params.legs } : {}),
      ...(params.flights && params.flights.length > 0 ? { flights: params.flights } : {}),
      ...(params.accommodations && params.accommodations.length > 0
        ? { accommodations: params.accommodations }
        : {}),
    });

    let raw: string;
    if (webSearchEnabled()) {
      try {
        raw = await runWithWebSearch(client, {
          model: ITINERARY_MODEL,
          system: ITINERARY_REVISION_SYSTEM_PROMPT,
          userContent,
          maxTokens: 16000,
        });
      } catch (err) {
        console.error("Web search planning failed, falling back:", err);
        raw = await this.plainItineraryCall(client, ITINERARY_REVISION_SYSTEM_PROMPT, userContent);
      }
    } else {
      raw = await this.plainItineraryCall(client, ITINERARY_REVISION_SYSTEM_PROMPT, userContent);
    }

    const jsonStr = extractJsonObject(raw);

    let itinerary: LLMItinerary;
    try {
      itinerary = JSON.parse(jsonStr) as LLMItinerary;
    } catch (err) {
      throw new Error(
        `LLM returned invalid JSON for itinerary revision. Raw response:\n${raw}\nParse error: ${err}`
      );
    }

    const MAX_ACTIVITIES_PER_DAY = MAX_ACTIVITIES_PER_REVISED_DAY;
    if (Array.isArray(itinerary.days)) {
      for (const day of itinerary.days) {
        if (
          Array.isArray(day.activities) &&
          day.activities.length > MAX_ACTIVITIES_PER_DAY
        ) {
          day.activities = day.activities.slice(0, MAX_ACTIVITIES_PER_DAY);
        }
      }
    }

    return itinerary;
  }

  async reviseActivity(
    params: ReviseActivityParams
  ): Promise<LLMActivity> {
    const client = this.getClient();

    const userContent = JSON.stringify({
      current_activity: {
        name: params.activity.name,
        description: params.activity.description,
        start_time: params.activity.start_time,
        estimated_time_hours: params.activity.estimated_time_hours,
        estimated_cost_usd: params.activity.estimated_cost_usd,
        place_name: params.activity.place_name,
        activity_type: params.activity.activity_type,
      },
      day_activities: (params.dayActivities ?? []).map((a) => ({
        name: a.name,
        start_time: a.start_time,
        estimated_time_hours: a.estimated_time_hours,
        place_name: a.place_name,
        activity_type: a.activity_type,
        is_current: a.activity_id === params.activity.activity_id,
      })),
      revision_instruction: params.instruction,
      day_date: params.dayDateContext,
      brief: params.brief,
      community_posts: params.rankedPosts.slice(0, 20),
    });

    const response = await client.messages.create({
      model: ITINERARY_MODEL,
      max_tokens: 4000,
      output_config: LOW_EFFORT,
      system: ACTIVITY_REVISION_SYSTEM_PROMPT,
      messages: [
        { role: "user", content: userContent },
      ],
    });

    const raw =
      (response.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("") ?? "");

    let jsonStr = raw.trim();
    const fence = jsonStr.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fence) jsonStr = fence[1].trim();
    if (!jsonStr.startsWith("{")) {
      const s = jsonStr.indexOf("{");
      const e = jsonStr.lastIndexOf("}");
      if (s !== -1 && e !== -1 && e > s) jsonStr = jsonStr.slice(s, e + 1);
    }

    let activity: LLMActivity;
    try {
      activity = JSON.parse(jsonStr) as LLMActivity;
    } catch (err) {
      throw new Error(
        `LLM returned invalid JSON for activity revision. Raw response:\n${raw}\nParse error: ${err}`
      );
    }

    return activity;
  }

  async reviseDay(params: ReviseDayParams): Promise<ReviseDayResult> {
    const client = this.getClient();

    const userContent = JSON.stringify({
      brief: params.brief,
      day_date: params.dayDate,
      current_activities: params.currentActivities,
      revision_instruction: params.instruction,
      standing_preferences: params.standingPreferences ?? [],
      community_posts: params.rankedPosts.slice(0, 20),
      ...(params.booking ? { booking: params.booking } : {}),
      ...(params.context ? { trip_context: params.context } : {}),
    });

    const response = await client.messages.create({
      model: ITINERARY_MODEL,
      max_tokens: 8000,
      output_config: LOW_EFFORT,
      system: DAY_REVISION_SYSTEM_PROMPT,
      messages: [
        { role: "user", content: userContent },
      ],
    });

    const raw =
      (response.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("") ?? "");

    let jsonStr = raw.trim();
    const fence = jsonStr.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fence) jsonStr = fence[1].trim();
    if (!jsonStr.startsWith("{")) {
      const s = jsonStr.indexOf("{");
      const e = jsonStr.lastIndexOf("}");
      if (s !== -1 && e !== -1 && e > s) jsonStr = jsonStr.slice(s, e + 1);
    }

    let parsed: {
      activities?: LLMActivity[];
      affects_other_days?: boolean;
      ripple_reason?: string;
    };
    try {
      parsed = JSON.parse(jsonStr) as typeof parsed;
    } catch (err) {
      throw new Error(
        `LLM returned invalid JSON for day revision. Raw response:\n${raw}\nParse error: ${err}`
      );
    }

    const activities = Array.isArray(parsed.activities) ? parsed.activities : [];
    return {
      // safety ceiling with headroom for explicit adds; pace drives the real count
      activities: activities.slice(0, MAX_ACTIVITIES_PER_REVISED_DAY),
      ripple:
        parsed.affects_other_days === true
          ? {
              reason:
                typeof parsed.ripple_reason === "string" && parsed.ripple_reason.trim()
                  ? parsed.ripple_reason.trim()
                  : "This change affects other days.",
            }
          : null,
    };
  }

  async generateDestinationGuide(destination: string): Promise<DestinationGuide> {
    const client = this.getClient();

    const userContent = `Destination: ${destination}`;
    let raw: string;
    const plain = async (): Promise<string> => {
      const response = await client.messages.create({
        model: ITINERARY_MODEL,
        max_tokens: 6000,
        output_config: LOW_EFFORT,
        system: DESTINATION_GUIDE_SYSTEM_PROMPT,
        messages: [
          { role: "user", content: userContent },
        ],
      });
      return (
        response.content
          .filter((block): block is Anthropic.TextBlock => block.type === "text")
          .map((block) => block.text)
          .join("")
      );
    };
    if (webSearchEnabled()) {
      try {
        raw = await runWithWebSearch(client, {
          model: ITINERARY_MODEL,
          system: DESTINATION_GUIDE_SYSTEM_PROMPT,
          userContent,
          maxTokens: 8000,
        });
      } catch (err) {
        console.error("Web search destination guide failed, falling back:", err);
        raw = await plain();
      }
    } else {
      raw = await plain();
    }

    const jsonStr = extractJsonObject(raw);

    let guide: DestinationGuide;
    try {
      guide = JSON.parse(jsonStr) as DestinationGuide;
    } catch (err) {
      throw new Error(
        `LLM returned invalid JSON for destination guide. Raw response:\n${raw}\nParse error: ${err}`
      );
    }

    return {
      destination: guide.destination || destination,
      known_for: guide.known_for ?? "",
      top_spots: Array.isArray(guide.top_spots) ? guide.top_spots : [],
      must_try_foods: Array.isArray(guide.must_try_foods)
        ? guide.must_try_foods
        : [],
    };
  }

  async discussItinerary(params: DiscussItineraryParams): Promise<string> {
    const client = this.getClient();

    const context = [
      "--- CURRENT ITINERARY ---",
      params.itineraryText,
      ...(params.guideText
        ? ["", "--- DESTINATION HIGHLIGHTS ---", params.guideText]
        : []),
    ].join("\n");

    const response = await client.messages.create({
      model: ITINERARY_MODEL,
      max_tokens: 4000,
      output_config: LOW_EFFORT,
      system: `${DISCUSS_SYSTEM_PROMPT}\n\n${context}`,
      messages: params.messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
    });

    return response.content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
  }
}

/**
 * Default provider singleton.
 * The planner engine imports this rather than instantiating directly,
 * making it easy to swap providers in tests.
 *
 * In demo mode this resolves to MockProvider, so no Anthropic call is ever
 * issued and no API key is required. Safe to evaluate at import time —
 * AnthropicProvider reads the key lazily, inside getClient().
 */
export const defaultProvider: LLMProvider = IS_MOCK
  ? new MockProvider()
  : new AnthropicProvider();
