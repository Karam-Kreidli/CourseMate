'use client';

import { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { campusFilter } from '@/lib/campus';
import { fetchAllRows } from '@/lib/supabase/fetchAll';
import { seatStatus } from '@/lib/seats';
import { useSemester } from '@/lib/SemesterContext';
import { getGuest, setGuest, clearGuest, guestProfile, refuse } from '@/lib/guest';
import PageShell from '@/components/PageShell';
import PageHeader from '@/components/PageHeader';
import InstructorFinder from '@/components/InstructorFinder';
import CourseHistory, { HistorySheet } from '@/components/CourseHistory';
import { ScheduleIcon, UserCheckIcon, DownloadIcon, CopyIcon, CheckIcon, CalendarPlusIcon, HistoryIcon, LockIcon } from '@/components/Icons';
import { historyTerms, termLabel, fetchHistoryCounts } from '@/lib/courseHistory';
import { decodeHtmlEntities } from '@/lib/text';
import { downloadSchedulePng, copySchedulePng } from '@/lib/schedulePng';
import { downloadScheduleIcs } from '@/lib/scheduleIcs';
import RoomLink from '@/components/RoomLink';
import styles from './schedule.module.css';

// ===== TIME PARSING UTILITIES =====

function parseDays(dayStr) {
    const dayMap = {
        'Mon': 'Mon', 'Tue': 'Tue', 'Wed': 'Wed', 'Thu': 'Thu',
        'Sun': 'Sun', 'Sat': 'Sat', 'Fri': 'Fri',
        // Legacy single-letter format
        'M': 'Mon', 'T': 'Tue', 'W': 'Wed', 'R': 'Thu', 'Su': 'Sun', 'S': 'Sat',
    };
    const days = [];
    // Handle both "Mon/Wed" and "M W" formats
    const parts = dayStr.trim().split(/[\s\/]+/);
    for (const p of parts) {
        if (dayMap[p]) days.push(dayMap[p]);
    }
    return days;
}

function parseTimeToMinutes(timeStr) {
    const str = timeStr.trim();
    // Try 12h format first: "08:00 AM"
    const match12 = str.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    if (match12) {
        let hours = parseInt(match12[1]);
        const minutes = parseInt(match12[2]);
        const period = match12[3].toUpperCase();
        if (period === 'PM' && hours !== 12) hours += 12;
        if (period === 'AM' && hours === 12) hours = 0;
        return hours * 60 + minutes;
    }
    // 24h format: "08:00", "14:50", "09:15"
    const match24 = str.match(/(\d{1,2}):(\d{2})/);
    if (match24) {
        return parseInt(match24[1]) * 60 + parseInt(match24[2]);
    }
    return 0;
}

function parseClassTime(classTimeStr) {
    // Handles both:
    //   "Mon/Wed 08:00-09:15"  (current DB format)
    //   "M W 08:00 AM-09:15 AM" (legacy format)
    //   "Mon 13:00-14:40" (single day)
    if (!classTimeStr) return [];
    // Split into day part and time part
    // Match: (day names or letters) then (time-time)
    const match = classTimeStr.match(/^(.+?)\s+(\d{1,2}:\d{2}(?:\s*[AP]M)?)\s*-\s*(\d{1,2}:\d{2}(?:\s*[AP]M)?)$/i);
    if (!match) return [];
    const days = parseDays(match[1]);
    const startMin = parseTimeToMinutes(match[2]);
    const endMin = parseTimeToMinutes(match[3]);
    return days.map(day => ({ day, start: startMin, end: endMin }));
}

function mapSectionsData(data) {
    if (!data) return [];
    return data.map(sec => ({
        ...sec,
        instructor: decodeHtmlEntities(sec.instructor)
    }));
}



// Display helper only -- used to label and order sections in the picker, never
// to decide which sections go together. Pairing comes from Banner (linkMap).
function getBaseSection(sectionNum) {
    // Strip trailing lab/tutorial letters, but preserve language indicators (A, E)
    // For example, '01A' -> '01A', '01AL' -> '01A', '51AT' -> '51A', '01X' -> '01', '01' -> '01'
    return sectionNum.replace(/[A-Za-z]+$/, (match) => {
        // If the suffix starts with A or E (language indicator), keep just that letter
        if (match[0].toUpperCase() === 'A' || match[0].toUpperCase() === 'E') {
            return match[0];
        }
        // Otherwise, strip all trailing letters
        return '';
    });
}

// Banner states outright which sections must be taken together; section_links
// holds that answer, and it is the only source of pairing in this file.
//
// Returns the partner sections, or null when Banner links this section to
// nothing -- which means it stands alone, not that we should guess.
function linkedPartners(section, courseSecs, linkMap) {
    const crns = linkMap && linkMap[section.crn];
    if (!crns || crns.length === 0) return null;
    const byCrn = new Map(courseSecs.map(s => [s.crn, s]));
    const found = crns.map(crn => byCrn.get(crn)).filter(Boolean);
    return found.length > 0 ? found : null;
}

const isTutorial = sec => sec.section_num.endsWith('T');

function timeSlotsConflict(slotsA, slotsB) {
    for (const a of slotsA) {
        for (const b of slotsB) {
            if (a.day === b.day && a.start < b.end && b.start < a.end) {
                return true;
            }
        }
    }
    return false;
}

// ===== FREE TIME =====

// Shortest class there is: a free stretch under this can hold nothing.
const MIN_GAP_MINUTES = 75;
// The break left between two classes.
const CLASS_BREAK = 15;
const GAP_CATEGORY_ORDER = ['Core', 'Major Elective', 'Support Elective', 'University Elective'];
const GAP_CATEGORY_LABEL = {
    'Core': 'Core',
    'Major Elective': 'Major electives',
    'Support Elective': 'Support electives',
    'University Elective': 'University electives',
};

// 1501372 -> 3: the hundreds digit of the course number is its year.
function courseLevel(courseId) {
    const n = Number(String(courseId).slice(-3, -2));
    return n >= 1 && n <= 6 ? n : null;
}

// Free stretches of one day between from and to (minutes), long enough for a class.
function freeStretches(dayBlocks, from, to) {
    const busy = [...dayBlocks].sort((a, b) => a.start - b.start);
    const free = [];
    let cursor = from;
    for (const b of busy) {
        if (b.start - cursor >= MIN_GAP_MINUTES) free.push({ start: cursor, end: b.start });
        cursor = Math.max(cursor, b.end);
    }
    if (to - cursor >= MIN_GAP_MINUTES) free.push({ start: cursor, end: to });
    return free;
}

function formatLength(minutes) {
    const h = Math.floor(minutes / 60), m = minutes % 60;
    return h ? `${h}h${m ? ` ${m}m` : ''}` : `${m}m`;
}

// ===== SCHEDULE ALGORITHM =====

// Which sections must be taken together comes entirely from Banner
// (section_links). There is no naming rule here on purpose: section numbers
// stopped predicting the pairing once registration was reorganised. 1502232
// has lectures 01/31 with labs 61L-64L, 0402202 pairs lecture 61 with either
// 61T or 65T, and 1502201 pairs link group D7 with T3. Any rule that guesses
// from '61L' -> '61' gets those wrong.
//
// Sections Banner does not link are standalone options: an all-lab course like
// 0402203 (61L-64L, no lecture) is four separate choices, not a lab hanging off
// something that does not exist.
function buildSectionGroups(sections, courseId, linkMap) {
    const courseSecs = sections.filter(sec => sec.course_id === courseId);
    if (courseSecs.length === 0) return [];

    const byCrn = new Map(courseSecs.map(s => [s.crn, s]));
    const partnersOf = sec => ((linkMap && linkMap[sec.crn]) || [])
        .map(crn => byCrn.get(crn))
        .filter(Boolean);

    const result = [];
    const visited = new Set();

    for (const start of courseSecs) {
        if (visited.has(start.crn)) continue;

        // Walk the links to collect everything that must be registered together.
        const component = [];
        const queue = [start];
        visited.add(start.crn);
        while (queue.length > 0) {
            const current = queue.shift();
            component.push(current);
            for (const partner of partnersOf(current)) {
                if (!visited.has(partner.crn)) {
                    visited.add(partner.crn);
                    queue.push(partner);
                }
            }
        }

        if (component.length === 1) {
            result.push({
                sections: component,
                slots: parseClassTime(start.class_time),
                courseId
            });
            continue;
        }

        // Banner wants one section from each link group in the component. Every
        // cross-group pair in the current data is linked, so the product of the
        // groups is exactly the set of legal combinations.
        const groups = new Map();
        for (const sec of component) {
            const key = sec.link_identifier || sec.crn;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(sec);
        }

        let combos = [[]];
        for (const members of groups.values()) {
            const next = [];
            for (const combo of combos) {
                for (const member of members) next.push([...combo, member]);
            }
            combos = next;
        }

        for (const combined of combos) {
            result.push({
                sections: combined,
                slots: combined.flatMap(sec => parseClassTime(sec.class_time)),
                courseId
            });
        }
    }

    return result;
}

function groupConflicts(groupA, groupB) {
    return timeSlotsConflict(groupA.slots, groupB.slots);
}

function generateSchedules(courseGroups, prefs, courseNames) {
    // courseGroups = { courseId: [group1, group2, ...], ... }
    const courseIds = Object.keys(courseGroups);
    if (courseIds.length === 0) return [];

    const beforeMin = prefs.noClassesBefore ? parseTimeToMinutes(prefs.noClassesBefore) : 0;
    const afterMin = prefs.noClassesAfter ? parseTimeToMinutes(prefs.noClassesAfter) : 24 * 60;
    const hasTimeConstraints = prefs.noClassesBefore || prefs.noClassesAfter;

    function applyFilters(useTimeConstraint) {
        const filtered = {};
        for (const cid of courseIds) {
            let groups = courseGroups[cid];

            // Pin filter (always hard)
            if (prefs.pinnedSections[cid]) {
                const pinnedBase = prefs.pinnedSections[cid];
                // Base pin means we must have the exact base section included
                groups = groups.filter(g =>
                    g.sections.some(s => s.section_num === pinnedBase)
                );
            }

            // Pin lab filter
            if (prefs.pinnedLabs && prefs.pinnedLabs[cid]) {
                const pinnedLab = prefs.pinnedLabs[cid];
                // Lab pin means we must have the exact lab section included
                groups = groups.filter(g =>
                    g.sections.some(s => s.section_num === pinnedLab)
                );
            }

            // Time range filter (only when useTimeConstraint is true)
            if (useTimeConstraint && hasTimeConstraints) {
                groups = groups.filter(g =>
                    g.slots.every(s => s.start >= beforeMin && s.end <= afterMin)
                );
            }

            // Language filter
            if (prefs.languagePref === 'english') {
                groups = groups.filter(g =>
                    g.sections.every(s => !s.section_num.endsWith('A'))
                );
            } else if (prefs.languagePref === 'arabic') {
                groups = groups.filter(g =>
                    g.sections.every(s => !s.section_num.endsWith('E'))
                );
            }

            // Mixed sections filter
            if (prefs.hideMixedSections) {
                groups = groups.filter(g =>
                    g.sections.every(s => s.campus !== 'main')
                );
            }

            // Hard elective filter for basket courses
            if (cid.startsWith('BASKET_')) {
                const prefsKey = cid.startsWith('BASKET_DEPT_') ? 'BASKET_DEPT' : cid;
                if (prefs.hardElectiveFilter?.[prefsKey]) {
                    // Only preferences the slot can still take: one ticked before
                    // the course was added to the cart on its own no longer counts.
                    const preferred = (prefs.preferredElectives?.[prefsKey] || [])
                        .filter(id => groups.some(g => g.courseId === id));
                    if (preferred.length > 0) {
                        groups = groups.filter(g =>
                            g.sections.some(s => preferred.includes(s.course_id))
                        );
                    }
                }
            }

            filtered[cid] = groups;
        }
        return filtered;
    }

    function solve(filteredGroups) {
        const results = [];
        const MAX_RESULTS = 100;

        function backtrack(idx, currentSchedule) {
            if (results.length >= MAX_RESULTS) return;
            if (idx === courseIds.length) {
                results.push([...currentSchedule]);
                return;
            }
            const cid = courseIds[idx];
            for (const group of filteredGroups[cid]) {
                let conflict = false;

                // For baskets (including DEPT_ELECTIVE), ensure we don't pick the same actual course twice
                const actualCourseId = group.courseId;

                for (const selected of currentSchedule) {
                    if (groupConflicts(group, selected)) {
                        conflict = true;
                        break;
                    }
                    if (actualCourseId === selected.courseId) {
                        conflict = true; // Same actual course selected for different slots
                        break;
                    }
                }
                if (!conflict) {
                    currentSchedule.push(group);
                    backtrack(idx + 1, currentSchedule);
                    currentSchedule.pop();
                }
            }
        }

        backtrack(0, []);
        return results;
    }

    // Try with time constraints first
    let results = solve(applyFilters(true));
    let timeRelaxed = false;

    // If no results and we had time constraints, relax them (unless strict mode)
    if (results.length === 0 && hasTimeConstraints && !prefs.strictTime) {
        results = solve(applyFilters(false));
        timeRelaxed = true;
    }

    // Score each schedule
    const scored = results.map(schedule => {
        let score = 80;
        const warnings = [];
        const allSlots = schedule.flatMap(g => g.slots);

        // Time constraint violation penalty (when relaxed)
        if (timeRelaxed && hasTimeConstraints) {
            let totalPenalty = 0;
            let maxEarly = 0;
            let maxLate = 0;
            let earlyCount = 0;
            let lateCount = 0;

            for (const s of allSlots) {
                if (prefs.noClassesBefore && s.start < beforeMin) {
                    const diff = beforeMin - s.start;
                    totalPenalty += 20 + (diff / 10);
                    maxEarly = Math.max(maxEarly, diff);
                    earlyCount++;
                }
                if (prefs.noClassesAfter && s.end > afterMin) {
                    const diff = s.end - afterMin;
                    totalPenalty += 20 + (diff / 10);
                    maxLate = Math.max(maxLate, diff);
                    lateCount++;
                }
            }
            score -= totalPenalty;

            if (earlyCount > 0) {
                warnings.push(`${earlyCount} class${earlyCount > 1 ? 'es' : ''} start${earlyCount === 1 ? 's' : ''} up to ${maxEarly} min early`);
            }
            if (lateCount > 0) {
                warnings.push(`${lateCount} class${lateCount > 1 ? 'es' : ''} end${lateCount === 1 ? 's' : ''} up to ${maxLate} min late`);
            }
        }

        // Gap preference scoring
        const daySlots = {};
        for (const s of allSlots) {
            if (!daySlots[s.day]) daySlots[s.day] = [];
            daySlots[s.day].push(s);
        }
        let totalGap = 0;
        for (const day of Object.keys(daySlots)) {
            const sorted = daySlots[day].sort((a, b) => a.start - b.start);
            for (let i = 1; i < sorted.length; i++) {
                totalGap += sorted[i].start - sorted[i - 1].end;
            }
        }
        if (prefs.gapPref === 'minimize') {
            score -= totalGap / 30; // Still penalize long gaps
        } else if (prefs.gapPref === 'prefer') {
            // Penalize for NOT having enough gaps (target ~120 mins)
            if (totalGap < 120) {
                score -= Math.max(0, (120 - totalGap) / 10);
            }
        }

        // Day compactness scoring
        const daysUsed = Object.keys(daySlots).length;
        if (prefs.compactPref === 'fewer') {
            // Penalize for more days (target 2 days)
            // 3 days = -5, 4 days = -10, 5 days = -15
            score -= Math.max(0, (daysUsed - 2) * 5);
        } else if (prefs.compactPref === 'spread') {
            // Penalize for fewer days (target 5 days)
            // 4 days = -5, 3 days = -10, 2 days = -15
            score -= Math.max(0, (5 - daysUsed) * 5);
        }

        // Instructor preference scoring
        for (const group of schedule) {
            const cid = group.courseId;
            if (prefs.preferredInstructors[cid]) {
                const pref = prefs.preferredInstructors[cid];
                const hasPref = group.sections.some(s => s.instructor === pref);

                if (!hasPref) {
                    score -= 15;
                    warnings.push(`Different instructor for ${courseNames[cid] || cid}`);
                } else {
                    // Instructor is present in at least ONE section (e.g., they teach the lab)
                    const lecture = group.sections.find(s => s.section_num === getBaseSection(s.section_num));
                    const labs = group.sections.filter(s => s.section_num !== getBaseSection(s.section_num) && !s.section_num.endsWith('T'));

                    if (lecture && lecture.instructor && lecture.instructor !== pref) {
                        warnings.push(`Different lecture instructor for ${courseNames[cid] || cid}`);
                    }

                    const differentLab = labs.find(l => l.instructor && l.instructor !== pref);
                    if (differentLab) {
                        warnings.push(`Different lab instructor for ${courseNames[cid] || cid}`);
                    }
                }
            }

            // Preferred elective scoring (soft boost)
            const basketId = group.originalCourseId;
            if (basketId?.startsWith('BASKET_')) {
                const isDept = basketId.startsWith('BASKET_DEPT_');
                const isSupport = basketId.startsWith('BASKET_SUPPORT_');
                const prefsKey = isDept ? 'BASKET_DEPT' : isSupport ? 'BASKET_SUPPORT' : basketId;

                if (!prefs.hardElectiveFilter?.[prefsKey]) {
                    const preferred = prefs.preferredElectives?.[prefsKey] || [];
                    if (preferred.length > 0 && preferred.includes(group.courseId)) {
                        if (isDept) {
                            const deptCount = schedule.filter(g => g.originalCourseId?.startsWith('BASKET_DEPT_')).length;
                            score += (20 / deptCount);
                        } else if (isSupport) {
                            const supportCount = schedule.filter(g => g.originalCourseId?.startsWith('BASKET_SUPPORT_')).length;
                            score += (20 / supportCount);
                        } else {
                            score += 20;
                        }
                    }
                }
            }
        }

        // Clamp & Round score
        score = Math.round(Math.max(0, Math.min(100, score)));

        return { schedule, score, warnings };
    });

    // Sort by score descending
    scored.sort((a, b) => b.score - a.score);
    return scored;
}

// ===== TIMETABLE RENDERING =====

const ALL_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu'];
const TIME_SLOTS = [];
for (let h = 8; h <= 20; h++) {
    TIME_SLOTS.push(h * 60); // Every hour from 8 AM to 8 PM
}

function formatTime(minutes) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    const period = h >= 12 ? 'PM' : 'AM';
    const displayH = h > 12 ? h - 12 : h === 0 ? 12 : h;
    return `${displayH}:${m.toString().padStart(2, '0')} ${period}`;
}

function formatTimeShort(minutes) {
    const h = Math.floor(minutes / 60);
    const period = h >= 12 ? 'PM' : 'AM';
    const displayH = h > 12 ? h - 12 : h === 0 ? 12 : h;
    return `${displayH} ${period}`;
}

// "2:00", "3:40": a time on the grid, where AM/PM is already plain.
function formatClock(minutes) {
    const h = Math.floor(minutes / 60);
    return `${h > 12 ? h - 12 : h || 12}:${String(minutes % 60).padStart(2, '0')}`;
}

// ===== MAIN COMPONENT =====

export default function SchedulePage() {
    const [profile, setProfile] = useState(null);
    // 'build' | 'instructor' | 'history': peer modes of this page.
    const [mode, setMode] = useState('build');
    // What the History tab should open: { courseId, courseName, term }. A new
    // object each time, so asking for the same course twice still reopens it.
    const [historyRequest, setHistoryRequest] = useState(null);
    // Whether History was reached from a build-tab shortcut, to offer the way back.
    const [historyFromBuild, setHistoryFromBuild] = useState(false);
    // The course whose quick look sheet is open, or null.
    const [sheetCourse, setSheetCourse] = useState(null);
    // course_id -> [{ term, sections }] for the term being planned and the past
    // terms History covers; null until loaded. Drives the picker's
    // "Not open this term, last ran ..." hint.
    const [termCounts, setTermCounts] = useState(null);
    const [majorInfo, setMajorInfo] = useState(null);
    const [courses, setCourses] = useState([]);
    const [selectedCourses, setSelectedCourses] = useState([]);
    const [courseSearch, setCourseSearch] = useState('');
    const [showDropdown, setShowDropdown] = useState(false);
    const [allSections, setAllSections] = useState({});
    // crn -> [partner crns], straight from Banner. Loaded once per term; the
    // whole term is a couple of hundred rows.
    const [linkMap, setLinkMap] = useState({});
    const [prefsOpen, setPrefsOpen] = useState(false);
    const [prefs, setPrefs] = useState({
        noClassesBefore: '',
        noClassesAfter: '',
        gapPref: 'none',
        compactPref: 'none',
        preferredInstructors: {},
        pinnedSections: {},
        pinnedLabs: {},
        strictTime: false,
        languagePref: 'any',
        preferredElectives: {},    // { BASKET_1: ['CS101', ...], BASKET_2: [] }
        hardElectiveFilter: {},    // { BASKET_1: false, BASKET_2: true }
        hideMixedSections: false,
    });
    const [generating, setGenerating] = useState(false);
    const [results, setResults] = useState(null);
    const [extraCourseNames, setExtraCourseNames] = useState({});
    const [extraCourseCredits, setExtraCourseCredits] = useState({});
    const [loadingCourseIds, setLoadingCourseIds] = useState(new Set());
    const [showCount, setShowCount] = useState(3);
    const [error, setError] = useState('');
    const [savedScheduleIdx, setSavedScheduleIdx] = useState(null);
    const [dbSavedSchedules, setDbSavedSchedules] = useState([]);
    const [showAlternatives, setShowAlternatives] = useState(false);
    const [restoringFromSave, setRestoringFromSave] = useState(false);
    const [xorCourseIds, setXorCourseIds] = useState(new Set());
    const [isSavingSchedule, setIsSavingSchedule] = useState(false);
    // course_id -> [cart course ids Banner lists as its prerequisites]. UOS
    // files corequisites in the same list, so this only ever drives a warning.
    const [prereqMap, setPrereqMap] = useState({});
    const router = useRouter();
    const supabase = createClient();
    const { selectedTerm } = useSemester();

    useEffect(() => { checkAuth(); }, []);

    // /schedule?mode=instructor opens the finder directly. Home's quick action
    // links here, and the old /instructors route redirects here.
    // /schedule?mode=history&course=0401211 opens History on that course.
    useEffect(() => {
        const params = new URLSearchParams(window.location.search);
        const requested = params.get('mode');
        if (requested === 'instructor') setMode('instructor');
        if (requested === 'history') {
            setMode('history');
            if (params.get('course')) setHistoryRequest({ courseId: params.get('course') });
        }
    }, []);

    // Keep the URL in step with the mode, so a refresh or a shared link lands
    // on the same one.
    const switchMode = (next, courseId = null) => {
        setMode(next);
        if (next !== 'history') setHistoryFromBuild(false);
        const url = new URL(window.location.href);
        if (next === 'build') url.searchParams.delete('mode');
        else url.searchParams.set('mode', next);
        if (next === 'history' && courseId) url.searchParams.set('course', courseId);
        else url.searchParams.delete('course');
        window.history.replaceState(null, '', url);
    };

    // A build-tab shortcut into History: the cart's quick look sheet, or the
    // picker's hint on a course that isn't open this term.
    const openHistory = (course, term = null) => {
        setSheetCourse(null);
        setShowDropdown(false);
        setHistoryRequest({ courseId: course.course_id, courseName: course.name, term });
        setHistoryFromBuild(true);
        switchMode('history', course.course_id);
        window.scrollTo({ top: 0 });
    };

    // Sections per course this term and in History's past terms, for the
    // picker. One grouped query covers the whole major.
    useEffect(() => {
        setTermCounts(null);
        if (!selectedTerm || courses.length === 0) return;
        let cancelled = false;
        fetchHistoryCounts(supabase, courses.map(c => c.course_id), [selectedTerm, ...historyTerms(selectedTerm)])
            .then(counts => { if (!cancelled) setTermCounts(counts); })
            .catch(() => {});
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [courses, selectedTerm]);

    // Reset state when semester changes
    // Load Banner's section pairings for the term.
    useEffect(() => {
        if (!selectedTerm) { setLinkMap({}); return; }
        let cancelled = false;
        (async () => {
            // Paged: Fall alone has over 2000 links, past PostgREST's 1000-row cap.
            const { data, error } = await fetchAllRows(() => supabase
                .from('section_links')
                .select('crn, linked_crn')
                .eq('term_code', selectedTerm)
                .order('crn').order('linked_crn'));
            if (cancelled) return;
            if (error || !data) { setLinkMap({}); return; }
            const map = {};
            for (const row of data) {
                (map[row.crn] = map[row.crn] || []).push(row.linked_crn);
            }
            setLinkMap(map);
        })();
        return () => { cancelled = true; };
    }, [selectedTerm]);

    // Prerequisite pairs inside the cart: a course and one it lists as a
    // prerequisite, both selected. Filtering both ends to the cart keeps this
    // to the handful of rows that can actually warn.
    const cartCourseKey = selectedCourses
        .map(c => c.course_id).filter(id => !id.startsWith('BASKET_')).sort().join(',');
    useEffect(() => {
        const ids = cartCourseKey ? cartCourseKey.split(',') : [];
        if (!selectedTerm || ids.length < 2) { setPrereqMap({}); return; }
        let cancelled = false;
        (async () => {
            const { data, error } = await supabase
                .from('course_prerequisites')
                .select('course_id, required_course_id')
                .eq('term_code', selectedTerm)
                .in('course_id', ids)
                .in('required_course_id', ids);
            if (cancelled) return;
            if (error || !data) { setPrereqMap({}); return; }
            const map = {};
            for (const row of data) {
                (map[row.course_id] = map[row.course_id] || []).push(row.required_course_id);
            }
            setPrereqMap(map);
        })();
        return () => { cancelled = true; };
    }, [selectedTerm, cartCourseKey]);

    useEffect(() => {
        if (!selectedTerm || !profile) return;
        setAllSections({});
        setResults(null);
        setError('');
        // Re-fetch sections for selected courses
        for (const c of selectedCourses) {
            fetchSectionsForCourse(c.course_id);
        }
    }, [selectedTerm]);

    // Fetch saved schedules whenever the profile or selected term settles.
    // Keyed on both so it fires once auth completes (client-side navigation,
    // where the term is already set at mount) and re-fires when the term
    // changes — instead of relying on a stale selectedTerm captured in checkAuth.
    useEffect(() => {
        if (!profile || profile.isGuest) return;
        fetchDbSavedSchedules(profile, selectedTerm);
    }, [profile, selectedTerm]);

    const checkAuth = async () => {
        const { data: { user } } = await supabase.auth.getUser();
        let profileData;
        if (user) {
            clearGuest();
            ({ data: profileData } = await supabase
                .from('profiles').select('*').eq('id', user.id).single());
            const isComplete = profileData?.name && profileData?.student_id && profileData?.phone;
            if (!isComplete || !profileData?.major) { router.push('/profile?selectMajor=true'); return; }
        } else {
            const guest = getGuest();
            if (!guest) { router.push('/auth'); return; }
            profileData = guestProfile(guest);
        }

        // Fetch major info
        let majorData;
        {
            const { data, error } = await supabase
                .from('majors').select('dept_electives_count, support_electives_count').eq('code', profileData.major).single();
            if (error) {
                // Fallback: support_electives_count column might not exist yet
                const { data: fallback } = await supabase
                    .from('majors').select('dept_electives_count').eq('code', profileData.major).single();
                majorData = fallback ? { ...fallback, support_electives_count: 0 } : null;
            } else {
                majorData = data;
            }
        }

        setMajorInfo(majorData || { dept_electives_count: 0 });
        setProfile(profileData);
        fetchCourses(profileData.major);

        // Saved schedules are fetched by a dedicated [profile, selectedTerm]
        // effect, so we don't fetch them here (which would capture a stale term).

        // Always restore the user's active "draft" selected courses cart
        const restored = await restoreSelectedCourses(profileData);

        // If we arrived via /schedule?course=ID (e.g. from the dashboard
        // "Electives offered" list), add that course to the cart.
        await addCourseFromQuery(profileData, restored || []);
    };

    const fetchDbSavedSchedules = async (prof, term) => {
        let query = supabase
            .from('saved_schedules')
            .select('*')
            .eq('user_id', prof.id)
            .order('created_at', { ascending: true });

        if (term) query = query.eq('term_code', term);

        const { data: savedData, error: savedError } = await query;

        if (savedError || !savedData || savedData.length === 0) {
            setDbSavedSchedules([]);
            return;
        }

        // Gather all unique CRNs and courseIDs to fetch
        const allCrns = new Set();
        const allCourseIds = new Set();
        savedData.forEach(dbObj => {
            const { courseGroups, selectedCourses: rawSelected } = dbObj.schedule_data;
            courseGroups.forEach(g => {
                if (g.sections) g.sections.forEach(crn => allCrns.add(crn));
            });
            rawSelected.forEach(c => allCourseIds.add(c.course_id));
        });

        // Fetch live section data
        const { data: rawLiveSections } = await supabase
            .from('sections')
            .select('*')
            .in('crn', Array.from(allCrns));
        // Same decoding every other section fetch gets — without it a restored
        // schedule showed "Mo&#39;ath" where a freshly built one showed "Mo'ath".
        const liveSections = mapSectionsData(rawLiveSections);

        // Fetch courses to update names/credits
        const { data: coursesData } = await supabase
            .from('courses')
            .select('course_id, course_name, credit_hours')
            .in('course_id', Array.from(allCourseIds));

        if (coursesData) {
            const newNames = {};
            const newCredits = {};
            coursesData.forEach(c => {
                newNames[c.course_id] = c.course_name;
                newCredits[c.course_id] = c.credit_hours;
            });
            setExtraCourseNames(prev => ({ ...prev, ...newNames }));
            setExtraCourseCredits(prev => ({ ...prev, ...newCredits }));
        }

        const sectionMap = {};
        if (liveSections) {
            liveSections.forEach(sec => { sectionMap[sec.crn] = sec; });
        }

        // Reconstruct
        const computedSchedules = [];
        savedData.forEach(dbObj => {
            const { score, warnings, courseGroups, selectedCourses: rawSelected } = dbObj.schedule_data;
            let missingFlag = false;

            const reconstructedGroups = courseGroups.map(g => {
                const mappedSections = g.sections.map(crn => {
                    if (sectionMap[crn]) return sectionMap[crn];
                    missingFlag = true;
                    return {
                        crn,
                        course_id: g.courseId,
                        section_num: 'CLOSED',
                        class_time: 'MISSING',
                        instructor: 'Section Unavailable',
                        isMissing: true,
                        campus: 'main'
                    };
                });
                return {
                    courseId: g.courseId,
                    originalCourseId: g.originalCourseId,
                    sections: mappedSections,
                    slots: mappedSections.filter(s => !s.isMissing).flatMap(s => parseClassTime(s.class_time))
                };
            });

            const updatedWarnings = [...(warnings || [])];
            if (missingFlag) {
                updatedWarnings.unshift("⚠️ One or more sections in this schedule are now CLOSED or DELETED from the catalogue.");
            }

            computedSchedules.push({
                dbId: dbObj.id,
                name: dbObj.name || null,
                schedule: reconstructedGroups,
                score,
                warnings: updatedWarnings,
                storedSelectedCourses: rawSelected
            });
        });

        setDbSavedSchedules(computedSchedules);
    };

    const getScheduleSignature = (schedule) => {
        return schedule
            .map(g => g.sections.map(s => s.crn || s.section_num).sort().join('-'))
            .sort()
            .join('|');
    };

    const savedSignatures = useMemo(() => {
        const map = new Map();
        dbSavedSchedules.forEach(savedObj => {
            map.set(getScheduleSignature(savedObj.schedule), savedObj.dbId);
        });
        return map;
    }, [dbSavedSchedules]);

    const handleSaveSchedule = async (resultToSave, name) => {
        if (isSavingSchedule) return;

        const newSig = getScheduleSignature(resultToSave.schedule);
        if (savedSignatures.has(newSig)) {
            setError('This exact schedule is already saved.');
            return;
        }

        if (dbSavedSchedules.length >= 3) {
            setError('You can only store up to 3 saved schedules at a time. Please delete one first.');
            return;
        }

        setIsSavingSchedule(true);
        try {
            const { schedule, score, warnings } = resultToSave;
            const scheduleData = {
                score,
                warnings,
                courseGroups: schedule.map(g => ({
                    courseId: g.courseId,
                    originalCourseId: g.originalCourseId,
                    sections: g.sections.map(s => s.crn)
                })),
                selectedCourses: selectedCourses.map(c => ({ course_id: c.course_id, name: c.name }))
            };

            const { error: saveError } = await supabase
                .from('saved_schedules')
                .insert([{ user_id: profile.id, schedule_data: scheduleData, term_code: selectedTerm, name: name?.trim().slice(0, 60) || null }]);

            if (saveError) {
                setError('Database Error: ' + saveError.message);
                return;
            }

            await fetchDbSavedSchedules(profile, selectedTerm);
        } finally {
            setIsSavingSchedule(false);
        }
    };

    const handleDeleteSavedSchedule = async (dbId) => {
        if (isSavingSchedule) return;
        setIsSavingSchedule(true);
        try {
            const { error: delError } = await supabase.from('saved_schedules').delete().eq('id', dbId);
            if (delError) {
                setError('Failed to delete schedule: ' + delError.message);
                return;
            }
            setDbSavedSchedules(prev => prev.filter(s => s.dbId !== dbId));
        } finally {
            setIsSavingSchedule(false);
        }
    };

    const restoreSelectedCourses = async (prof) => {
        try {
            // A guest's cart is kept in this browser, beside their major and campus.
            let rawCart = getGuest()?.cart;
            if (!prof.isGuest) {
                const { data: cartData } = await supabase
                    .from('profiles')
                    .select('schedule_cart')
                    .eq('id', prof.id)
                    .single();
                rawCart = cartData?.schedule_cart;
            }
            if (!rawCart) return [];

            // Determine the active term — selectedTerm may not be ready yet on first load
            const activeTerm = selectedTerm || localStorage.getItem('selectedTerm');

            // Support both old format { courses, xor } and new per-term format { termCode: { courses, xor } }
            let cart;
            if (rawCart.courses) {
                // Old format — treat as current term and migrate
                cart = rawCart;
                // Migrate to new format in background
                if (activeTerm) {
                    const newFormat = { [activeTerm]: rawCart };
                    supabase.from('profiles').update({ schedule_cart: newFormat }).eq('id', prof.id);
                }
            } else if (activeTerm && rawCart[activeTerm]) {
                cart = rawCart[activeTerm];
            } else {
                return [];
            }

            if (!cart?.courses?.length) return [];

            const savedCourses = cart.courses;
            const savedXor = cart.xor || [];

            // Separate basket/special courses from real course IDs
            const realCourseIds = savedCourses.filter(c => !c.course_id.startsWith('BASKET_')).map(c => c.course_id);
            const basketCourses = savedCourses.filter(c => c.course_id.startsWith('BASKET_'));

            let restoredCourses = [...basketCourses];

            if (realCourseIds.length > 0) {
                const { data: courseData } = await supabase
                    .from('courses').select('course_id, course_name, credit_hours').in('course_id', realCourseIds);
                if (courseData) {
                    restoredCourses = restoredCourses.concat(
                        courseData.map(c => ({ course_id: c.course_id, name: c.course_name, credit_hours: c.credit_hours || 0 }))
                    );
                }
            }

            if (restoredCourses.length === 0) return [];

            setSelectedCourses(restoredCourses);
            if (savedXor.length) {
                setXorCourseIds(new Set(savedXor));
            }

            for (const c of restoredCourses) {
                fetchSectionsForCourse(c.course_id, prof);
            }
            return restoredCourses;
        } catch (e) {
            console.error('Error restoring cart from DB:', e);
            return [];
        }
    };

    // Add the course passed via ?course=COURSE_ID (e.g. from the dashboard
    // "Electives offered" list) to the cart, deduping against whatever was
    // just restored. Called after restoreSelectedCourses so its setState
    // doesn't clobber the addition.
    const addCourseFromQuery = async (prof, currentCourses) => {
        if (typeof window === 'undefined') return;
        const courseId = new URLSearchParams(window.location.search).get('course');
        if (!courseId || courseId.startsWith('BASKET_')) return;

        // Strip the param so a refresh doesn't re-add the course.
        window.history.replaceState({}, '', '/schedule');

        if (currentCourses.find(c => c.course_id === courseId)) return;
        if (currentCourses.length >= 8) {
            setError('You can add at most 8 courses to a schedule.');
            return;
        }

        const { data } = await supabase
            .from('courses').select('course_id, course_name, credit_hours')
            .eq('course_id', courseId).single();
        if (!data) return;

        const courseObj = { course_id: data.course_id, name: data.course_name, credit_hours: data.credit_hours || 0 };
        setSelectedCourses(prev => prev.find(c => c.course_id === courseObj.course_id) ? prev : [...prev, courseObj]);
        setResults(null);
        fetchSectionsForCourse(courseObj.course_id, prof);
    };

    // Persist selected courses to Supabase (debounced, keyed by term)
    useEffect(() => {
        if (!profile || !selectedTerm) return;
        // Don't save on initial mount — wait for restore to finish
        const activeTerm = selectedTerm;
        const timer = setTimeout(async () => {
            if (profile.isGuest) {
                const guest = getGuest();
                if (!guest) return;
                const cart = { ...guest.cart };
                if (selectedCourses.length > 0) cart[activeTerm] = { courses: selectedCourses, xor: [...xorCourseIds] };
                else delete cart[activeTerm];
                setGuest({ ...guest, cart });
                return;
            }

            // Read current cart object, update only the current term's key
            const { data: current } = await supabase
                .from('profiles')
                .select('schedule_cart')
                .eq('id', profile.id)
                .single();

            let existingCart = current?.schedule_cart || {};
            // If old format, migrate first
            if (existingCart.courses) {
                existingCart = { [activeTerm]: existingCart };
            }

            if (selectedCourses.length > 0) {
                existingCart[activeTerm] = { courses: selectedCourses, xor: [...xorCourseIds] };
            } else {
                delete existingCart[activeTerm];
            }

            await supabase
                .from('profiles')
                .update({ schedule_cart: Object.keys(existingCart).length > 0 ? existingCart : null })
                .eq('id', profile.id);
        }, 1000);
        return () => clearTimeout(timer);
    }, [selectedCourses, xorCourseIds, profile, selectedTerm]);

    // Guest mode: the campus a profile would supply, picked on the page instead.
    // Reloads the cart's sections for it, as a term change does.
    const switchGuestCampus = (gender) => {
        if (gender === profile.gender) return;
        const next = { ...profile, gender };
        setGuest({ ...getGuest(), gender });
        setProfile(next);
        setAllSections({});
        setResults(null);
        for (const c of selectedCourses) fetchSectionsForCourse(c.course_id, next);
    };

    const fetchCourses = async (userMajor) => {
        if (!userMajor) return;
        const { data: majorCourses } = await supabase
            .from('major_courses').select('course_id').eq('major_code', userMajor);
        if (!majorCourses?.length) return;
        const courseIds = majorCourses.map(mc => mc.course_id);
        const { data } = await supabase
            .from('courses').select('course_id, course_name, credit_hours').in('course_id', courseIds).order('course_id');

        setCourses((data || []).map(c => ({ course_id: c.course_id, name: c.course_name, credit_hours: c.credit_hours || 0 })));
    };

    // Some courses split their sections between majors by instructor (e.g. a
    // course taught by one professor for CPE and another for CYBER). Those rules
    // live in course_major_rules. If a course has rules, keep only the sections
    // whose instructor is allowed for the student's major; an instructor with no
    // rule for that course is treated as unrestricted. Courses with no rules are
    // returned untouched (the common case — one extra tiny indexed lookup).
    const applyMajorRules = async (courseId, sections, prof) => {
        const major = prof?.major;
        if (!major || sections.length === 0) return sections;

        const { data: rules } = await supabase
            .from('course_major_rules')
            .select('instructor, allowed_major')
            .eq('course_id', courseId);
        if (!rules || rules.length === 0) return sections;

        const norm = v => decodeHtmlEntities(String(v || '')).trim().toLowerCase();
        const ruledInstructors = new Set(rules.map(r => norm(r.instructor)));
        const allowedForMajor = new Set(
            rules.filter(r => r.allowed_major === major).map(r => norm(r.instructor))
        );

        return sections.filter(s => {
            const instr = norm(s.instructor);
            if (!ruledInstructors.has(instr)) return true; // unclassified instructor → unrestricted
            return allowedForMajor.has(instr);             // classified → must match major
        });
    };

    const fetchSectionsForCourse = async (courseId, profileOverride) => {
        setLoadingCourseIds(prev => new Set([...prev, courseId]));
        const prof = profileOverride || profile;
        const campusFilterFor = campusFilter(prof?.gender);
        // The cart is restored before the semester context loads, so fall back
        // to the saved term like the restore does. Never query without a term:
        // that mixes every semester's sections into the cart. With none yet,
        // the selectedTerm effect fetches once it arrives.
        const term = selectedTerm || localStorage.getItem('selectedTerm');

        try {
            if (!term) return;
            // Handle Department Electives
            if (courseId.startsWith('BASKET_DEPT')) {
                if (!prof?.major) {
                    setAllSections(prev => ({ ...prev, [courseId]: [] })); // Use passed courseId (e.g. BASKET_DEPT_1)
                    return;
                }

                // 1. Get courses in this major marked as 'Major Elective'
                const { data: majorElectives } = await supabase
                    .from('major_courses')
                    .select('course_id')
                    .eq('major_code', prof.major)
                    .eq('category', 'Major Elective');

                if (!majorElectives?.length) {
                    setAllSections(prev => ({ ...prev, [courseId]: [] }));
                    return;
                }

                const electiveIds = majorElectives.map(mc => mc.course_id);

                // Need course names for the dropdown/display
                const { data: courseData } = await supabase
                    .from('courses')
                    .select('course_id, course_name, credit_hours')
                    .in('course_id', electiveIds);

                const newExtraNames = {};
                const newExtraCredits = {};
                if (courseData) {
                    courseData.forEach(c => {
                        newExtraNames[c.course_id] = c.course_name;
                        newExtraCredits[c.course_id] = c.credit_hours || 0;
                    });
                    setExtraCourseNames(prev => ({ ...prev, ...newExtraNames }));
                    setExtraCourseCredits(prev => ({ ...prev, ...newExtraCredits }));
                }

                // 2. Get sections for these courses
                let electiveQuery = supabase
                    .from('sections')
                    .select('*')
                    .in('course_id', electiveIds)
                    .or(campusFilterFor).eq('is_active', true)
                    .order('section_num');
                electiveQuery = electiveQuery.eq('term_code', term);
                const { data } = await electiveQuery;

                setAllSections(prev => ({ ...prev, [courseId]: mapSectionsData(data) || [] })); // Assign to specific slot
                return;
            }

            // Handle Support Electives
            if (courseId.startsWith('BASKET_SUPPORT')) {
                if (!prof?.major) {
                    setAllSections(prev => ({ ...prev, [courseId]: [] }));
                    return;
                }

                // Get courses in this major marked as 'Support Elective'
                const { data: supportElectives } = await supabase
                    .from('major_courses')
                    .select('course_id')
                    .eq('major_code', prof.major)
                    .eq('category', 'Support Elective');

                if (!supportElectives?.length) {
                    setAllSections(prev => ({ ...prev, [courseId]: [] }));
                    return;
                }

                const electiveIds = supportElectives.map(mc => mc.course_id);

                const { data: courseData } = await supabase
                    .from('courses')
                    .select('course_id, course_name, credit_hours')
                    .in('course_id', electiveIds);

                const newExtraNames = {};
                const newExtraCredits = {};
                if (courseData) {
                    courseData.forEach(c => {
                        newExtraNames[c.course_id] = c.course_name;
                        newExtraCredits[c.course_id] = c.credit_hours || 0;
                    });
                    setExtraCourseNames(prev => ({ ...prev, ...newExtraNames }));
                    setExtraCourseCredits(prev => ({ ...prev, ...newExtraCredits }));
                }

                let supportQuery = supabase
                    .from('sections')
                    .select('*')
                    .in('course_id', electiveIds)
                    .or(campusFilterFor).eq('is_active', true)
                    .order('section_num');
                supportQuery = supportQuery.eq('term_code', term);
                const { data } = await supportQuery;

                setAllSections(prev => ({ ...prev, [courseId]: mapSectionsData(data) || [] }));
                return;
            }

            // Handle Basket Wildcards
            if (courseId.startsWith('BASKET_')) {
                const basketName = courseId === 'BASKET_1' ? 'Basket 1' : 'Basket 2';
                // 1. Get courses in this basket
                const { data: basketCoursesRaw } = await supabase
                    .from('courses')
                    .select('course_id, course_name, credit_hours, restricted_majors')
                    .eq('university_elective_basket', basketName);

                // Basket courses are shared across all majors unless restricted_majors
                // names specific majors — then only those majors may take the course.
                const basketCourses = (basketCoursesRaw || []).filter(c => {
                    const r = c.restricted_majors;
                    if (!r || r.length === 0) return true;
                    return prof?.major && r.includes(prof.major);
                });

                if (!basketCourses.length) {
                    setAllSections(prev => ({ ...prev, [courseId]: [] }));
                    return;
                }

                const newExtraNames = {};
                const newExtraCredits = {};
                basketCourses.forEach(c => {
                    newExtraNames[c.course_id] = c.course_name;
                    newExtraCredits[c.course_id] = c.credit_hours || 0;
                });
                setExtraCourseNames(prev => ({ ...prev, ...newExtraNames }));
                setExtraCourseCredits(prev => ({ ...prev, ...newExtraCredits }));

                const courseIds = basketCourses.map(c => c.course_id);

                // 2. Get sections for these courses
                let basketQuery = supabase
                    .from('sections')
                    .select('*')
                    .in('course_id', courseIds)
                    .or(campusFilterFor).eq('is_active', true)
                    .order('section_num');
                basketQuery = basketQuery.eq('term_code', term);
                const { data } = await basketQuery;

                setAllSections(prev => ({ ...prev, [courseId]: mapSectionsData(data) || [] }));
                return;
            }

            let regularQuery = supabase
                .from('sections').select('*').eq('course_id', courseId)
                .or(campusFilterFor).eq('is_active', true).order('section_num');
            regularQuery = regularQuery.eq('term_code', term);
            const { data } = await regularQuery;
            const mapped = await applyMajorRules(courseId, mapSectionsData(data) || [], prof);
            setAllSections(prev => ({ ...prev, [courseId]: mapped }));
        } finally {
            setLoadingCourseIds(prev => {
                const next = new Set(prev);
                next.delete(courseId);
                return next;
            });
        }
    };

    // ===== Fill a free time =====
    // Everything a free-time search needs for this term, major and campus,
    // loaded on the first search and reused after: the study plan's sections,
    // course names, and prerequisites.
    const gapPool = useRef(null);
    const loadGapPool = async () => {
        const key = `${selectedTerm}|${profile?.major}|${profile?.gender}`;
        if (gapPool.current?.key === key) return gapPool.current;

        const { data: plan } = await supabase
            .from('major_courses').select('course_id, category').eq('major_code', profile.major);
        const category = {};
        for (const r of plan || []) {
            // A course listed twice keeps its most required category.
            const cur = category[r.course_id];
            if (!cur || GAP_CATEGORY_ORDER.indexOf(r.category) < GAP_CATEGORY_ORDER.indexOf(cur)) category[r.course_id] = r.category;
        }
        const ids = Object.keys(category);
        const chunks = [];
        for (let i = 0; i < ids.length; i += 200) chunks.push(ids.slice(i, i + 200));

        const [secParts, courseParts, ruleParts, prereqParts] = await Promise.all([
            Promise.all(chunks.map(chunk => fetchAllRows(() => supabase
                .from('sections').select('*')
                .in('course_id', chunk)
                .eq('term_code', selectedTerm).eq('is_active', true)
                .or(campusFilter(profile?.gender))
                .order('crn')))),
            Promise.all(chunks.map(chunk => supabase
                .from('courses').select('course_id, course_name, credit_hours').in('course_id', chunk))),
            Promise.all(chunks.map(chunk => supabase
                .from('course_major_rules').select('course_id, instructor, allowed_major').in('course_id', chunk))),
            Promise.all(chunks.map(chunk => supabase
                .from('course_prerequisites').select('course_id, required_course_id').in('course_id', chunk))),
        ]);

        const courses = {};
        for (const { data } of courseParts) for (const c of data || []) {
            courses[c.course_id] = { name: c.course_name, credits: c.credit_hours || 0 };
        }

        // The same instructor-by-major rule applyMajorRules applies to a cart course.
        const norm = v => decodeHtmlEntities(String(v || '')).trim().toLowerCase();
        const rules = {};
        for (const { data } of ruleParts) for (const r of data || []) {
            const entry = rules[r.course_id] || (rules[r.course_id] = { ruled: new Set(), allowed: new Set() });
            entry.ruled.add(norm(r.instructor));
            if (r.allowed_major === profile.major) entry.allowed.add(norm(r.instructor));
        }
        const sections = mapSectionsData(secParts.flatMap(part => part.data || [])).filter(sec => {
            const r = rules[sec.course_id];
            const instr = norm(sec.instructor);
            return !r || !r.ruled.has(instr) || r.allowed.has(instr);
        });

        const prereqs = {};
        for (const { data } of prereqParts) for (const r of data || []) {
            const list = prereqs[r.course_id] || (prereqs[r.course_id] = []);
            if (!list.includes(r.required_course_id)) list.push(r.required_course_id);
        }
        // Names for prerequisites outside the plan.
        const missing = [...new Set(Object.values(prereqs).flat())].filter(id => !courses[id]);
        if (missing.length) {
            const { data } = await supabase.from('courses').select('course_id, course_name').in('course_id', missing.slice(0, 200));
            for (const c of data || []) courses[c.course_id] = { name: c.course_name, credits: 0 };
        }

        gapPool.current = { key, category, courses, sections, prereqs };
        return gapPool.current;
    };

    // Courses from the student's plan with a section that has a meeting on
    // `day` inside start..end and clashes with nothing in `schedule`. One entry
    // per course: its earliest fitting option, and how many others fit too.
    const findCoursesForGap = async (day, start, end, schedule) => {
        const pool = await loadGapPool();
        const exclude = new Set([...selectedCourses.map(c => c.course_id), ...schedule.map(g => g.courseId)]);
        const levels = schedule.map(g => courseLevel(g.courseId)).filter(Boolean).sort((a, b) => a - b);
        const usual = levels.length ? levels[Math.floor(levels.length / 2)] : null;
        const inSchedule = new Set(schedule.map(g => g.courseId));

        const byCourse = {};
        for (const sec of pool.sections) (byCourse[sec.course_id] = byCourse[sec.course_id] || []).push(sec);

        const found = [];
        for (const [cid, secs] of Object.entries(byCourse)) {
            if (exclude.has(cid)) continue;
            const startOnDay = g => Math.min(...g.slots.filter(sl => sl.day === day).map(sl => sl.start));
            const fits = buildSectionGroups(secs, cid, linkMap)
                .filter(g => g.slots.some(sl => sl.day === day && sl.start >= start && sl.end <= end)
                    && schedule.every(sg => !groupConflicts(g, sg)))
                .sort((a, b) => startOnDay(a) - startOnDay(b));
            if (fits.length === 0) continue;

            const level = courseLevel(cid);
            const req = pool.prereqs[cid] || [];
            const reqName = id => pool.courses[id]?.name || id;
            const reqInSchedule = req.filter(id => inSchedule.has(id));
            const notes = req.length ? [`Requires ${req.map(id => `${reqName(id)} (${id})`).join(' or ')}`] : [];

            found.push({
                courseId: cid,
                name: pool.courses[cid]?.name || cid,
                credits: pool.courses[cid]?.credits || 0,
                category: pool.category[cid],
                group: fits[0],
                others: fits.length - 1,
                notes,
                sortKey: [
                    GAP_CATEGORY_ORDER.indexOf(pool.category[cid]),
                    reqInSchedule.length ? 1 : 0,
                    usual && level ? Math.abs(level - usual) : 0,
                    startOnDay(fits[0]),
                ],
            });
        }
        found.sort((a, b) => {
            for (let i = 0; i < a.sortKey.length; i++) if (a.sortKey[i] !== b.sortKey[i]) return a.sortKey[i] - b.sortKey[i];
            return a.courseId.localeCompare(b.courseId);
        });
        return found;
    };

    // Adds a course from a free-time search, then generates again once its
    // sections are loaded, with the schedule it was picked on (plus the
    // section picked) shown first.
    const [regenAfterAdd, setRegenAfterAdd] = useState(null);
    const addCourseFromGap = (course, focus) => {
        if (selectedCourses.length >= 8) { setError('You can add at most 8 courses to a schedule.'); return; }
        setSelectedCourses(prev => [...prev, course]);
        fetchSectionsForCourse(course.course_id);
        setRegenAfterAdd({ courseId: course.course_id, focus });
    };
    useEffect(() => {
        if (!regenAfterAdd || !allSections[regenAfterAdd.courseId]) return;
        if (!selectedCourses.some(c => c.course_id === regenAfterAdd.courseId)) return;
        setRegenAfterAdd(null);
        handleGenerate(regenAfterAdd.focus);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [regenAfterAdd, allSections, selectedCourses]);

    const addCourse = (course) => {
        if (selectedCourses.find(c => c.course_id === course.course_id)) return;
        if (selectedCourses.length >= 8) return;
        setSelectedCourses(prev => [...prev, course]);
        setCourseSearch('');
        setShowDropdown(false);
        setResults(null);
        fetchSectionsForCourse(course.course_id);
    };

    const addDeptElective = () => {
        const maxElectives = majorInfo?.dept_electives_count || 0;
        const hasSupportElectives = majorInfo?.support_electives_count > 0;
        const label = hasSupportElectives ? 'Major Elective' : 'Department Elective';

        if (maxElectives === 0) {
            setError(`Your major does not have ${label.toLowerCase()}s configured.`);
            return;
        }

        // Find next available department elective ID
        let nextIndex = 1;
        while (selectedCourses.find(c => c.course_id === `BASKET_DEPT_${nextIndex}`)) {
            nextIndex++;
        }

        // Max based on major
        if (nextIndex > maxElectives) {
            setError(`Maximum of ${maxElectives} ${label.toLowerCase()}s allowed for your major.`);
            return;
        }

        addCourse({
            course_id: `BASKET_DEPT_${nextIndex}`,
            name: `${label} ${nextIndex}`,
            is_basket: true,
            basket_name: label
        });
    };

    const addSupportElective = () => {
        const maxElectives = majorInfo?.support_electives_count || 0;

        if (maxElectives === 0) {
            setError('Your major does not have support electives configured.');
            return;
        }

        let nextIndex = 1;
        while (selectedCourses.find(c => c.course_id === `BASKET_SUPPORT_${nextIndex}`)) {
            nextIndex++;
        }

        if (nextIndex > maxElectives) {
            setError(`Maximum of ${maxElectives} support electives allowed for your major.`);
            return;
        }

        addCourse({
            course_id: `BASKET_SUPPORT_${nextIndex}`,
            name: `Support Elective ${nextIndex}`,
            is_basket: true,
            basket_name: 'Support Elective'
        });
    };

    const removeCourse = (courseId) => {
        setSelectedCourses(prev => {
            const next = prev.filter(c => c.course_id !== courseId);

            // Cleanup shared BASKET_DEPT preferences if the last one was removed
            if (courseId.startsWith('BASKET_DEPT_') && !next.some(c => c.course_id.startsWith('BASKET_DEPT_'))) {
                setPrefs(p => {
                    const pe = { ...p.preferredElectives }; delete pe['BASKET_DEPT'];
                    const hf = { ...p.hardElectiveFilter }; delete hf['BASKET_DEPT'];
                    return { ...p, preferredElectives: pe, hardElectiveFilter: hf };
                });
            }
            // Cleanup shared BASKET_SUPPORT preferences if the last one was removed
            if (courseId.startsWith('BASKET_SUPPORT_') && !next.some(c => c.course_id.startsWith('BASKET_SUPPORT_'))) {
                setPrefs(p => {
                    const pe = { ...p.preferredElectives }; delete pe['BASKET_SUPPORT'];
                    const hf = { ...p.hardElectiveFilter }; delete hf['BASKET_SUPPORT'];
                    return { ...p, preferredElectives: pe, hardElectiveFilter: hf };
                });
            }
            return next;
        });
        setAllSections(prev => { const n = { ...prev }; delete n[courseId]; return n; });
        setPrefs(prev => {
            const pi = { ...prev.preferredInstructors }; delete pi[courseId];
            const ps = { ...prev.pinnedSections }; delete ps[courseId];
            const pl = { ...prev.pinnedLabs }; delete pl[courseId];
            const pe = { ...prev.preferredElectives }; delete pe[courseId];
            const hf = { ...prev.hardElectiveFilter }; delete hf[courseId];
            return { ...prev, preferredInstructors: pi, pinnedSections: ps, pinnedLabs: pl, preferredElectives: pe, hardElectiveFilter: hf };
        });
        // Clean up XOR set
        setXorCourseIds(prev => {
            const next = new Set(prev);
            next.delete(courseId);
            return next;
        });
        setResults(null);
    };

    const toggleXor = (courseId) => {
        setXorCourseIds(prev => {
            const next = new Set(prev);
            if (next.has(courseId)) {
                next.delete(courseId);
            } else {
                next.add(courseId);
            }
            return next;
        });
        setResults(null);
    };

    const filteredCourses = courseSearch.length >= 2
        ? courses.filter(c =>
            !selectedCourses.find(sc => sc.course_id === c.course_id) && (
                c.name?.toLowerCase().includes(courseSearch.toLowerCase()) ||
                c.course_id?.includes(courseSearch)
            )
        ).slice(0, 8)
        : [];

    // For a picker course with no sections in the term being planned, what to
    // say about it instead: when it last ran, if in History's terms. Null when
    // it is open, or while the term's own sections aren't known (a term not
    // loaded yet would otherwise mark every course closed).
    const notOpenNote = (courseId) => {
        if (!termCounts) return null;
        const termLoaded = Object.values(termCounts).some(list => list.some(e => e.term === selectedTerm));
        if (!termLoaded) return null;
        const list = termCounts[courseId] || [];
        if (list.some(e => e.term === selectedTerm)) return null;
        const last = list.find(e => e.term !== selectedTerm);
        const closed = `Not open in ${termLabel(selectedTerm)}.`;
        return last
            ? `${closed} Last ran ${termLabel(last.term)}, ${last.sections} ${last.sections === 1 ? 'section' : 'sections'}.`
            : `${closed} Not offered in the last ${historyTerms(selectedTerm).length} terms either.`;
    };

    // Get unique instructors for a course
    const getInstructors = (courseId) => {
        const secs = allSections[courseId] || [];
        const instructors = new Set();
        secs.forEach(s => { if (s.instructor) instructors.add(s.instructor); });
        return [...instructors].sort();
    };

    // Get unique base (lecture) sections
    const getBaseSections = (courseId) => {
        const secs = allSections[courseId] || [];
        const baseMap = {};
        for (const s of secs) {
            const base = getBaseSection(s.section_num);
            if (!baseMap[base]) {
                baseMap[base] = s;
            } else if (s.section_num === base) {
                baseMap[base] = s;
            }
        }
        return Object.values(baseMap).sort((a, b) =>
            getBaseSection(a.section_num).localeCompare(getBaseSection(b.section_num))
        );
    };

    // Labs offered for a pinned lecture come from Banner's links only. A course
    // Banner does not link has no attached labs by definition -- its lab
    // sections are standalone options and appear in their own right.
    const getLabSections = (courseId, pinnedBase) => {
        const secs = allSections[courseId] || [];
        if (!pinnedBase) {
            return secs.filter(s => linkMap[s.crn] && !isTutorial(s))
                .sort((a, b) => a.section_num.localeCompare(b.section_num));
        }

        const pinnedSec = secs.find(s => s.section_num === pinnedBase);
        const partners = pinnedSec ? linkedPartners(pinnedSec, secs, linkMap) : null;
        if (!partners) return [];

        return partners.filter(s => !isTutorial(s))
            .sort((a, b) => a.section_num.localeCompare(b.section_num));
    };

    // focus (from a free-time add): a schedule to show first, as it is.
    const handleGenerate = (focus) => {
        setError('');
        if (selectedCourses.length === 0) { setError('Please add at least one course'); return; }

        // Check if all sections are loaded
        const missing = selectedCourses.filter(c => !allSections[c.course_id]);
        if (missing.length > 0) { setError('Still loading section data...'); return; }

        setGenerating(true);
        setResults(null);
        setShowCount(3);

        // Use setTimeout to avoid blocking the UI
        setTimeout(() => {
            try {
                // Helper to build groups for a single course
                const inCart = new Set(selectedCourses.map(c => c.course_id));
                const buildGroupsForCourse = (c) => {
                    const sections = allSections[c.course_id] || [];
                    if (c.course_id.startsWith('BASKET_')) {
                        const sectionsByCourse = {};
                        for (const sec of sections) {
                            if (!sectionsByCourse[sec.course_id]) sectionsByCourse[sec.course_id] = [];
                            sectionsByCourse[sec.course_id].push(sec);
                        }
                        let basketOptions = [];
                        for (const [subCourseId, subSections] of Object.entries(sectionsByCourse)) {
                            // A course already in the cart is its own course, so the slot needs a different one.
                            if (inCart.has(subCourseId)) continue;
                            const subGroups = buildSectionGroups(subSections, subCourseId, linkMap);
                            subGroups.forEach(g => g.originalCourseId = c.course_id);
                            basketOptions = basketOptions.concat(subGroups);
                        }
                        return basketOptions;
                    } else {
                        return buildSectionGroups(sections, c.course_id, linkMap);
                    }
                };

                // Build course name map
                const courseNames = {};
                for (const c of selectedCourses) {
                    courseNames[c.course_id] = c.name;
                }

                // Split courses into normal and XOR
                const activeXor = selectedCourses.filter(c => xorCourseIds.has(c.course_id));
                const normalCourses = selectedCourses.filter(c => !xorCourseIds.has(c.course_id));

                // Build groups for normal courses
                const baseCourseGroups = {};
                for (const c of normalCourses) {
                    baseCourseGroups[c.course_id] = buildGroupsForCourse(c);
                }

                // Check if any normal course has no available groups
                for (const c of normalCourses) {
                    if (baseCourseGroups[c.course_id].length === 0) {
                        setError(`No available sections found for ${c.name} (${c.course_id})`);
                        setGenerating(false);
                        return;
                    }
                }

                let allScored;

                if (activeXor.length <= 1) {
                    // No XOR logic needed (0 or 1 XOR course = normal behavior)
                    const courseGroups = { ...baseCourseGroups };
                    for (const c of activeXor) {
                        courseGroups[c.course_id] = buildGroupsForCourse(c);
                    }
                    // Check XOR course groups too
                    for (const c of activeXor) {
                        if (courseGroups[c.course_id].length === 0) {
                            setError(`No available sections found for ${c.name} (${c.course_id})`);
                            setGenerating(false);
                            return;
                        }
                    }
                    allScored = generateSchedules(courseGroups, prefs, courseNames);
                } else {
                    // XOR logic: generate schedules for each XOR course individually,
                    // combined with all normal courses, then merge results
                    allScored = [];
                    for (const xorCourse of activeXor) {
                        const groups = buildGroupsForCourse(xorCourse);
                        if (groups.length === 0) continue; // Skip XOR courses with no sections

                        const courseGroups = { ...baseCourseGroups, [xorCourse.course_id]: groups };
                        const scored = generateSchedules(courseGroups, prefs, courseNames);
                        scored.forEach(r => {
                            r.xorSelected = { id: xorCourse.course_id, name: xorCourse.name };
                        });
                        allScored = allScored.concat(scored);
                    }
                    // Re-sort merged results by score and cap at 100
                    allScored.sort((a, b) => b.score - a.score);
                    allScored = allScored.slice(0, 100);
                }

                if (focus?.schedule) {
                    // It may be missing (the search stops at 100, and doesn't
                    // apply the time preferences), so it goes in as it is.
                    const want = getScheduleSignature(focus.schedule);
                    const i = allScored.findIndex(r => getScheduleSignature(r.schedule) === want);
                    const mine = i >= 0 ? allScored.splice(i, 1)[0] : { schedule: focus.schedule, score: focus.score, warnings: [] };
                    allScored = [{ ...mine, addedNote: focus.note }, ...allScored];
                }
                setResults(allScored);
                setSavedScheduleIdx(null);
                setShowAlternatives(false);
                // Clear saved schedule when regenerating
                localStorage.removeItem('schedule_saved');
            } catch (e) {
                setError('Error generating schedules: ' + e.message);
            }
            setGenerating(false);
        }, 50);
    };

    const handleGenerateBestEffort = () => {
        setError('');
        setGenerating(true);
        setResults(null);
        setShowCount(3);

        setTimeout(() => {
            try {
                const inCart = new Set(selectedCourses.map(c => c.course_id));
                const buildGroupsForCourse = (c) => {
                    const sections = allSections[c.course_id] || [];
                    if (c.course_id.startsWith('BASKET_')) {
                        const sectionsByCourse = {};
                        for (const sec of sections) {
                            if (!sectionsByCourse[sec.course_id]) sectionsByCourse[sec.course_id] = [];
                            sectionsByCourse[sec.course_id].push(sec);
                        }
                        let basketOptions = [];
                        for (const [subCourseId, subSections] of Object.entries(sectionsByCourse)) {
                            // A course already in the cart is its own course, so the slot needs a different one.
                            if (inCart.has(subCourseId)) continue;
                            const subGroups = buildSectionGroups(subSections, subCourseId, linkMap);
                            subGroups.forEach(g => g.originalCourseId = c.course_id);
                            basketOptions = basketOptions.concat(subGroups);
                        }
                        return basketOptions;
                    } else {
                        return buildSectionGroups(sections, c.course_id, linkMap);
                    }
                };

                const courseNames = {};
                const allCourseGroups = {};
                for (const c of selectedCourses) {
                    courseNames[c.course_id] = c.name;
                    const groups = buildGroupsForCourse(c);
                    if (groups.length > 0) {
                        allCourseGroups[c.course_id] = groups;
                    }
                }

                const courseIds = Object.keys(allCourseGroups);

                // Generate all combinations of a given size
                const getCombinations = (arr, size) => {
                    if (size === 0) return [[]];
                    if (arr.length < size) return [];
                    const results = [];
                    for (let i = 0; i <= arr.length - size; i++) {
                        const rest = getCombinations(arr.slice(i + 1), size - 1);
                        for (const combo of rest) {
                            results.push([arr[i], ...combo]);
                        }
                    }
                    return results;
                };

                // Try subsets from largest (N-1) to smallest (1)
                let allScored = [];
                for (let size = courseIds.length - 1; size >= 1; size--) {
                    const combos = getCombinations(courseIds, size);
                    for (const combo of combos) {
                        const subGroups = {};
                        for (const cid of combo) {
                            subGroups[cid] = allCourseGroups[cid];
                        }
                        const scored = generateSchedules(subGroups, prefs, courseNames);
                        // Tag each result with which courses were dropped
                        const dropped = courseIds.filter(id => !combo.includes(id));
                        const droppedNames = dropped.map(id => courseNames[id] || id);
                        scored.forEach(r => {
                            r.warnings = [
                                `Excluded: ${droppedNames.join(', ')}`,
                                ...r.warnings
                            ];
                        });
                        allScored = allScored.concat(scored);
                    }
                    if (allScored.length > 0) break; // Found results at this size, stop
                }

                allScored.sort((a, b) => b.score - a.score);
                allScored = allScored.slice(0, 100);

                setResults(allScored);
                setSavedScheduleIdx(null);
                setShowAlternatives(false);
                localStorage.removeItem('schedule_saved');
            } catch (e) {
                setError('Error generating schedules: ' + e.message);
            }
            setGenerating(false);
        }, 50);
    };

    const courseNameMap = useMemo(() => {
        const m = { ...extraCourseNames };
        selectedCourses.forEach(c => { m[c.course_id] = c.name; });
        return m;
    }, [selectedCourses, extraCourseNames]);

    const courseCreditsMap = useMemo(() => {
        const m = { ...extraCourseCredits };
        selectedCourses.forEach(c => { m[c.course_id] = c.credit_hours || 0; });
        return m;
    }, [selectedCourses, extraCourseCredits]);

    // Warning text for a course whose listed prerequisite is also in the cart.
    const prereqNote = (courseId) => {
        const names = (prereqMap[courseId] || []).map(id => courseNameMap[id] || id);
        if (names.length === 0) return null;
        const one = names.length === 1;
        const list = one ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
        return `${list} ${one ? 'is' : 'are'} listed as ${one ? 'a prerequisite' : 'prerequisites'}. `
            + `Taking both together only works if ${one ? "it's a co-requisite" : "they're co-requisites"}. Check before you register.`;
    };

    // Close dropdown on outside click
    useEffect(() => {
        const handler = () => setShowDropdown(false);
        document.addEventListener('click', handler);
        return () => document.removeEventListener('click', handler);
    }, []);

    // Scroll to top when an error appears
    useEffect(() => {
        if (error) {
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }
    }, [error]);

    if (!profile) {
        return (
            <PageShell>
                <div className={styles.spinner} style={{ margin: '60px auto' }}></div>
            </PageShell>
        );
    }

    return (
        <PageShell>
                <PageHeader title="Schedule" />

                {/* Building a timetable and looking up an instructor answer the
                    same question — when does this happen — so they are peer
                    modes here rather than separate destinations. */}
                <div className={styles.modeCard} role="tablist" aria-label="Schedule mode">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={mode === 'build'}
                        className={`${styles.modeBtn} ${mode === 'build' ? styles.modeBtnActive : ''}`}
                        onClick={() => switchMode('build')}
                    >
                        <ScheduleIcon width={16} height={16} />
                        <span className={styles.modeLabelLong}>Build schedule</span>
                        <span className={styles.modeLabelShort}>Build</span>
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={mode === 'instructor'}
                        className={`${styles.modeBtn} ${mode === 'instructor' ? styles.modeBtnActive : ''}`}
                        onClick={() => switchMode('instructor')}
                    >
                        <UserCheckIcon width={16} height={16} />
                        <span className={styles.modeLabelLong}>Find instructor</span>
                        <span className={styles.modeLabelShort}>Instructor</span>
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={mode === 'history'}
                        className={`${styles.modeBtn} ${mode === 'history' ? styles.modeBtnActive : ''}`}
                        onClick={() => switchMode('history')}
                    >
                        <HistoryIcon width={16} height={16} />
                        <span className={styles.modeLabelLong}>Course history</span>
                        <span className={styles.modeLabelShort}>History</span>
                    </button>
                </div>

                {mode === 'instructor' && <InstructorFinder />}

                {mode === 'history' && (
                    <CourseHistory
                        request={historyRequest}
                        onBackToBuild={historyFromBuild ? () => switchMode('build') : null}
                    />
                )}

                {sheetCourse && (
                    <HistorySheet
                        course={sheetCourse}
                        onClose={() => setSheetCourse(null)}
                        onSeeAll={(term) => openHistory(sheetCourse, term)}
                    />
                )}

                <main className={styles.main} hidden={mode !== 'build'}>
                    {error && <div className={styles.error}>{error}</div>}

                    {/* A signed-in student's campus comes from their profile. A
                        guest has none, so they pick which sections to see. */}
                    {profile.isGuest && (
                        <div className={`${styles.card} ${styles.section}`}>
                            <div className={styles.sectionTitle}>Campus</div>
                            <div className={styles.toggleRow}>
                                {[['male', "Men's campus"], ['female', "Women's campus"]].map(([g, label]) => (
                                    <button
                                        key={g}
                                        type="button"
                                        className={`${styles.toggleBtn} ${profile.gender === g ? styles.toggleBtnActive : ''}`}
                                        onClick={() => switchGuestCampus(g)}
                                    >
                                        {label}
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* SAVED SCHEDULES WIDGET */}
                    {dbSavedSchedules.length > 0 && (
                        <div className={styles.section}>
                            <div className={styles.sectionHeader}>
                                <h2 className={styles.sectionTitle}>Your Saved Schedules ({dbSavedSchedules.length}/3)</h2>
                            </div>
                            {dbSavedSchedules.map((savedObj, i) => (
                                <ScheduleCard
                                    key={savedObj.dbId}
                                    result={savedObj}
                                    rank={savedObj.name || `Saved schedule ${i + 1}`}
                                    courseNameMap={courseNameMap}
                                    courseCreditsMap={courseCreditsMap}
                                    selectedCourses={savedObj.storedSelectedCourses}
                                    onSave={null}
                                    onUnsave={() => handleDeleteSavedSchedule(savedObj.dbId)}
                                    isSaved={true}
                                    initiallyCollapsed={true}
                                    isSavingSchedule={isSavingSchedule}
                                />
                            ))}
                        </div>
                    )}

                    {/* Step 1: Course Selection — compact when results exist */}
                    {results && results.length > 0 ? (
                        <div className={styles.compactBar}>
                            <div className={styles.compactCourses}>
                                {selectedCourses.map(c => (
                                    <span
                                        key={c.course_id}
                                        className={`${styles.compactChip} ${prereqMap[c.course_id] ? styles.compactChipPrereq : ''}`}
                                        title={prereqNote(c.course_id) || undefined}
                                    >{c.course_id}</span>
                                ))}
                            </div>
                            <button className={styles.editCoursesBtn} onClick={() => setResults(null)}>Edit Courses</button>
                        </div>
                    ) : (
                        <div className={`${styles.card} ${styles.section}`}>
                            <div className={styles.sectionTitle}>Select Courses</div>
                            <div className={styles.searchWrapper} onClick={e => e.stopPropagation()}>
                                <input type="text" value={courseSearch} onChange={(e) => { setCourseSearch(e.target.value); setShowDropdown(true); }} onFocus={() => setShowDropdown(true)} className={styles.input} placeholder="Search by course name or ID..." autoComplete="off" />
                                {showDropdown && filteredCourses.length > 0 && (
                                    <div className={styles.dropdown}>
                                        {filteredCourses.map(course => {
                                            const closedNote = notOpenNote(course.course_id);
                                            if (!closedNote) {
                                                return (
                                                    <button key={course.course_id} type="button" className={styles.dropdownItem} onClick={() => addCourse(course)}>
                                                        <span className={styles.dropdownId}>{course.course_id}</span>
                                                        <span className={styles.dropdownName}>{course.name}</span>
                                                    </button>
                                                );
                                            }
                                            return (
                                                <div key={course.course_id} className={styles.dropdownClosed}>
                                                    <div className={styles.dropdownClosedHead}>
                                                        <span className={styles.dropdownId}>{course.course_id}</span>
                                                        <span className={styles.dropdownName}>{course.name}</span>
                                                    </div>
                                                    <div className={styles.dropdownClosedFoot}>
                                                        <span>{closedNote}</span>
                                                        <button type="button" className={styles.dropdownHistoryBtn} onClick={() => openHistory(course)}>
                                                            History
                                                        </button>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>



                            {selectedCourses.length > 0 ? (
                                <div className={styles.selectedCourses}>
                                    {selectedCourses.map(c => (
                                        <div key={c.course_id} className={`${styles.courseChip} ${xorCourseIds.has(c.course_id) ? styles.courseChipXor : ''}`}>
                                            <div className={styles.courseChipInfo}>
                                                <span className={styles.courseChipName}>{c.name}</span>
                                                <span className={styles.courseChipId}>{c.course_id}</span>
                                                {loadingCourseIds.has(c.course_id) && <span className={styles.spinner} style={{ width: 12, height: 12, borderWidth: 2, marginLeft: 8 }}></span>}
                                                {prereqMap[c.course_id] && (
                                                    <span className={styles.prereqNote}>
                                                        <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                            <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
                                                            <path d="M12 9v4" />
                                                            <path d="M12 17h.01" />
                                                        </svg>
                                                        <span>{prereqNote(c.course_id)}</span>
                                                    </span>
                                                )}
                                            </div>
                                            <div className={styles.courseChipActions}>
                                                {/^\d+$/.test(c.course_id) && (
                                                    <button
                                                        type="button"
                                                        className={styles.historyBtn}
                                                        onClick={() => setSheetCourse(c)}
                                                        aria-label={`Past terms for ${c.name}`}
                                                        title="How this course ran in past terms"
                                                    >
                                                        <HistoryIcon width={16} height={16} />
                                                    </button>
                                                )}
                                                <button className={`${styles.xorToggle} ${xorCourseIds.has(c.course_id) ? styles.xorToggleActive : ''}`} onClick={() => toggleXor(c.course_id)} title="Exclusive Or: only one XOR course will appear per schedule">XOR</button>
                                                <button className={styles.removeBtn} onClick={() => removeCourse(c.course_id)}>×</button>
                                            </div>
                                        </div>
                                    ))}
                                    {xorCourseIds.size >= 1 && (
                                        <div className={styles.xorInfo}>
                                            Schedules will include only one of the XOR courses at a time.
                                        </div>
                                    )}
                                </div>
                            ) : (
                                <div className={styles.emptyCourses}>
                                    Add courses to build your schedule
                                </div>
                            )}

                            <div className={styles.basketButtons}>
                                <button className={styles.basketBtn} onClick={() => addCourse({ course_id: 'BASKET_1', name: 'University Elective (Basket 1)', is_basket: true, basket_name: 'Basket 1' })}>
                                    + <span className={styles.basketBtnLong}>University</span><span className={styles.basketBtnShort}>Univ.</span> Elective 1
                                </button>
                                <button className={styles.basketBtn} onClick={() => addCourse({ course_id: 'BASKET_2', name: 'University Elective (Basket 2)', is_basket: true, basket_name: 'Basket 2' })}>
                                    + <span className={styles.basketBtnLong}>University</span><span className={styles.basketBtnShort}>Univ.</span> Elective 2
                                </button>
                                {majorInfo?.dept_electives_count > 0 && majorInfo?.support_electives_count > 0 ? (
                                    <>
                                        <button className={styles.basketBtn} onClick={addDeptElective}>
                                            + Major Elective
                                        </button>
                                        <button className={styles.basketBtn} onClick={addSupportElective}>
                                            + Support Elective
                                        </button>
                                    </>
                                ) : majorInfo?.dept_electives_count > 0 ? (
                                    <button className={`${styles.basketBtn} ${styles.basketBtnFull}`} onClick={addDeptElective}>
                                        + Department Elective
                                    </button>
                                ) : null}
                            </div>
                        </div>
                    )}

                    {/* Step 2: Preferences — hidden when results showing */}
                    {selectedCourses.length > 0 && !results && (
                        <div className={styles.section}>
                            <div className={styles.prefsCard}>
                                <div className={styles.prefsHeader} onClick={() => setPrefsOpen(!prefsOpen)}>
                                    <span className={styles.prefsHeaderTitle}>Preferences</span>
                                    <span className={`${styles.prefsChevron} ${prefsOpen ? styles.prefsChevronOpen : ''}`}>
                                        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                            <path d="m6 9 6 6 6-6" />
                                        </svg>
                                    </span>
                                </div>
                                {prefsOpen && (
                                    <div className={styles.prefsBody}>
                                        {/* Time Constraints */}
                                        <div className={styles.prefGroup}>
                                            <span className={styles.prefLabel}>Time Constraints</span>
                                            <div className={styles.timeRow}>
                                                <span className={styles.timeSep}>No classes before</span>
                                                <select className={styles.timeInput} value={prefs.noClassesBefore} onChange={e => setPrefs(p => ({ ...p, noClassesBefore: e.target.value }))}>
                                                    <option value="">Any</option>
                                                    <option value="09:30 AM">9:30 AM</option>
                                                    <option value="11:00 AM">11:00 AM</option>
                                                    <option value="12:30 PM">12:30 PM</option>
                                                    <option value="02:00 PM">2:00 PM</option>
                                                </select>
                                            </div>
                                            <div className={styles.timeRow}>
                                                {/* End times, since a class must end by it. */}
                                                <span className={styles.timeSep}>Finish by</span>
                                                <select className={styles.timeInput} value={prefs.noClassesAfter} onChange={e => setPrefs(p => ({ ...p, noClassesAfter: e.target.value }))}>
                                                    <option value="">Any</option>
                                                    <option value="01:45 PM">1:45 PM</option>
                                                    <option value="03:15 PM">3:15 PM</option>
                                                    <option value="04:45 PM">4:45 PM</option>
                                                    <option value="06:15 PM">6:15 PM</option>
                                                </select>
                                            </div>
                                        </div>

                                        <div className={styles.prefGroup}>
                                            <span className={styles.prefLabel}>Section Language</span>
                                            <div className={styles.toggleRow}>
                                                <button className={`${styles.toggleBtn} ${prefs.languagePref === 'any' ? styles.toggleBtnActive : ''}`} onClick={() => setPrefs(p => ({ ...p, languagePref: 'any' }))}>Any</button>
                                                <button className={`${styles.toggleBtn} ${prefs.languagePref === 'english' ? styles.toggleBtnActive : ''}`} onClick={() => setPrefs(p => ({ ...p, languagePref: 'english' }))}>English</button>
                                                <button className={`${styles.toggleBtn} ${prefs.languagePref === 'arabic' ? styles.toggleBtnActive : ''}`} onClick={() => setPrefs(p => ({ ...p, languagePref: 'arabic' }))}>Arabic</button>
                                            </div>
                                        </div>

                                        <div className={styles.prefGroup}>
                                            <label className={styles.checkboxLabel} style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.9rem', color: 'var(--text-secondary)' }}>
                                                <input
                                                    type="checkbox"
                                                    checked={prefs.strictTime}
                                                    onChange={e => setPrefs(p => ({ ...p, strictTime: e.target.checked }))}
                                                    style={{ width: '16px', height: '16px' }}
                                                />
                                                Strict time constraints (don't show alternatives)
                                            </label>
                                        </div>

                                        <div className={styles.prefGroup}>
                                            <label className={styles.checkboxLabel} style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.9rem', color: 'var(--text-secondary)' }}>
                                                <input
                                                    type="checkbox"
                                                    checked={prefs.hideMixedSections}
                                                    onChange={e => setPrefs(p => ({ ...p, hideMixedSections: e.target.checked }))}
                                                    style={{ width: '16px', height: '16px' }}
                                                />
                                                Hide mixed sections (main campus)
                                            </label>
                                        </div>

                                        {/* Gap Preference */}
                                        <div className={styles.prefGroup}>
                                            <span className={styles.prefLabel}>Gap Preference</span>
                                            <div className={styles.toggleRow}>
                                                <button className={`${styles.toggleBtn} ${prefs.gapPref === 'none' ? styles.toggleBtnActive : ''}`} onClick={() => setPrefs(p => ({ ...p, gapPref: 'none' }))}>No preference</button>
                                                <button className={`${styles.toggleBtn} ${prefs.gapPref === 'minimize' ? styles.toggleBtnActive : ''}`} onClick={() => setPrefs(p => ({ ...p, gapPref: 'minimize' }))}>No gaps</button>
                                                <button className={`${styles.toggleBtn} ${prefs.gapPref === 'prefer' ? styles.toggleBtnActive : ''}`} onClick={() => setPrefs(p => ({ ...p, gapPref: 'prefer' }))}>Prefer gaps</button>
                                            </div>
                                        </div>

                                        {/* Compactness */}
                                        <div className={styles.prefGroup}>
                                            <span className={styles.prefLabel}>Day Spread</span>
                                            <div className={styles.toggleRow}>
                                                <button className={`${styles.toggleBtn} ${prefs.compactPref === 'none' ? styles.toggleBtnActive : ''}`} onClick={() => setPrefs(p => ({ ...p, compactPref: 'none' }))}>No preference</button>
                                                <button className={`${styles.toggleBtn} ${prefs.compactPref === 'fewer' ? styles.toggleBtnActive : ''}`} onClick={() => setPrefs(p => ({ ...p, compactPref: 'fewer' }))}>Fewer days</button>
                                                <button className={`${styles.toggleBtn} ${prefs.compactPref === 'spread' ? styles.toggleBtnActive : ''}`} onClick={() => setPrefs(p => ({ ...p, compactPref: 'spread' }))}>Spread out</button>
                                            </div>
                                        </div>

                                        {/* Per-course preferences */}
                                        {selectedCourses.map(c => {
                                            const isBasket = c.course_id.startsWith('BASKET_');
                                            const isDeptBasket = c.course_id.startsWith('BASKET_DEPT_');
                                            const isSupportBasket = c.course_id.startsWith('BASKET_SUPPORT_');

                                            // If it's a department basket, only show preferences for the FIRST one added
                                            if (isDeptBasket) {
                                                const firstDeptBasket = selectedCourses.find(sc => sc.course_id.startsWith('BASKET_DEPT_'));
                                                if (c.course_id !== firstDeptBasket.course_id) return null;
                                            }
                                            if (isSupportBasket) {
                                                const firstSupportBasket = selectedCourses.find(sc => sc.course_id.startsWith('BASKET_SUPPORT_'));
                                                if (c.course_id !== firstSupportBasket.course_id) return null;
                                            }

                                            if (isBasket) {
                                                const prefsKey = isDeptBasket ? 'BASKET_DEPT' : isSupportBasket ? 'BASKET_SUPPORT' : c.course_id;
                                                const displayName = isDeptBasket ? (majorInfo?.support_electives_count > 0 ? 'Major Electives' : 'Department Electives') : isSupportBasket ? 'Support Electives' : c.name;

                                                const basketSections = allSections[c.course_id] || [];
                                                const subCourseIds = [...new Set(basketSections.map(s => s.course_id))]
                                                    .filter(id => !selectedCourses.some(sc => sc.course_id === id)).sort();
                                                if (subCourseIds.length === 0) return null;

                                                const preferred = prefs.preferredElectives?.[prefsKey] || [];
                                                const isHard = prefs.hardElectiveFilter?.[prefsKey] || false;

                                                const toggleElective = (subId) => {
                                                    setPrefs(p => {
                                                        const current = p.preferredElectives?.[prefsKey] || [];
                                                        const next = current.includes(subId)
                                                            ? current.filter(x => x !== subId)
                                                            : [...current, subId];
                                                        return { ...p, preferredElectives: { ...p.preferredElectives, [prefsKey]: next } };
                                                    });
                                                };

                                                return (
                                                    <div key={prefsKey} className={styles.prefCourseItem}>
                                                        <div className={styles.prefCourseName}>{displayName}</div>
                                                        <div className={styles.prefGroup}>
                                                            <span className={styles.prefLabel}>Preferred Courses</span>
                                                            <div className={styles.electiveList}>
                                                                {subCourseIds.map(subId => (
                                                                    <label key={subId} className={styles.electiveItem}>
                                                                        <input type="checkbox" checked={preferred.includes(subId)} onChange={() => toggleElective(subId)} />
                                                                        <span className={styles.electiveId}>{subId}</span>
                                                                        {extraCourseNames[subId] && (
                                                                            <span className={styles.electiveName}>{extraCourseNames[subId]}</span>
                                                                        )}
                                                                    </label>
                                                                ))}
                                                            </div>
                                                        </div>
                                                        {preferred.length > 0 && (
                                                            <label className={styles.electiveHardFilter}>
                                                                <input type="checkbox" checked={isHard} onChange={e => setPrefs(p => ({ ...p, hardElectiveFilter: { ...p.hardElectiveFilter, [prefsKey]: e.target.checked } }))} />
                                                                <span>Only show schedules with selected courses</span>
                                                            </label>
                                                        )}
                                                    </div>
                                                );
                                            }

                                            // Regular (non-basket) course
                                            const instructors = getInstructors(c.course_id);
                                            const baseSections = getBaseSections(c.course_id);
                                            const pinnedBaseId = prefs.pinnedSections[c.course_id] || '';
                                            const labSections = getLabSections(c.course_id, pinnedBaseId);

                                            if (instructors.length === 0 && baseSections.length === 0 && labSections.length === 0) return null;

                                            return (
                                                <div key={c.course_id} className={styles.prefCourseItem}>
                                                    <div className={styles.prefCourseName}>{c.course_id} · {c.name}</div>
                                                    {instructors.length > 1 && (
                                                        <div className={styles.prefGroup}>
                                                            <span className={styles.prefLabel}>Preferred Instructor</span>
                                                            <select className={styles.select} value={prefs.preferredInstructors[c.course_id] || ''} onChange={e => setPrefs(p => ({ ...p, preferredInstructors: { ...p.preferredInstructors, [c.course_id]: e.target.value } }))}>
                                                                <option value="">Any instructor</option>
                                                                {instructors.map(i => <option key={i} value={i}>{i}</option>)}
                                                            </select>
                                                        </div>
                                                    )}
                                                    {baseSections.length > 1 && (
                                                        <div className={styles.prefGroup}>
                                                            <span className={styles.prefLabel}>Pin Lecture Section</span>
                                                            <select className={styles.select} value={pinnedBaseId} onChange={e => {
                                                                const newVal = e.target.value;
                                                                setPrefs(p => {
                                                                    const next = { ...p, pinnedSections: { ...p.pinnedSections, [c.course_id]: newVal } };
                                                                    // Clear pinned lab if it no longer belongs to the newly pinned lecture
                                                                    if (newVal && p.pinnedLabs?.[c.course_id]) {
                                                                        const pl = p.pinnedLabs[c.course_id];
                                                                        if (getBaseSection(pl) !== newVal) {
                                                                            delete next.pinnedLabs[c.course_id];
                                                                        }
                                                                    }
                                                                    return next;
                                                                });
                                                            }}>
                                                                <option value="">Any lecture</option>
                                                                {baseSections.map(s => {
                                                                    const baseNum = getBaseSection(s.section_num);
                                                                    return (
                                                                        <option key={baseNum} value={baseNum}>
                                                                            Section {baseNum}{s.class_time ? ` · ${s.class_time}` : ''}{s.instructor ? ` · ${s.instructor}` : ''}{(() => { const q = seatStatus(s); return q ? ` · ${q.label}` : ''; })()}
                                                                        </option>
                                                                    );
                                                                })}
                                                            </select>
                                                        </div>
                                                    )}
                                                    {labSections.length > 1 && (
                                                        <div className={styles.prefGroup}>
                                                            <span className={styles.prefLabel}>Pin Lab Section</span>
                                                            <select className={styles.select} value={prefs.pinnedLabs?.[c.course_id] || ''} onChange={e => setPrefs(p => ({ ...p, pinnedLabs: { ...(p.pinnedLabs || {}), [c.course_id]: e.target.value } }))}>
                                                                <option value="">Any lab</option>
                                                                {labSections.map(s => (
                                                                    <option key={s.section_num} value={s.section_num}>
                                                                        Lab {s.section_num}{s.class_time ? ` · ${s.class_time}` : ''}{s.instructor ? ` · ${s.instructor}` : ''}{(() => { const q = seatStatus(s); return q ? ` · ${q.label}` : ''; })()}
                                                                    </option>
                                                                ))}
                                                            </select>
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>
                        </div>
                    )}

                    {/* Generate Button — hidden when results showing */}
                    {selectedCourses.length > 0 && !results && (
                        <button className={styles.generateBtn} onClick={() => handleGenerate()} disabled={generating || loadingCourseIds.size > 0} style={loadingCourseIds.size > 0 ? { opacity: 0.7, cursor: 'not-allowed' } : {}}>
                            {generating ? <span className={styles.spinner}></span> : (loadingCourseIds.size > 0 ? 'Loading course data...' : 'Generate Schedules')}
                        </button>
                    )}

                    {/* Results */}
                    {results && results.length > 0 && (
                        <div className={styles.section}>
                            <div className={styles.resultsHeader}>
                                <span className={styles.resultsTitle}>Generated Schedules</span>
                                <span className={styles.resultsCount}>{results.length} found</span>
                            </div>
                            {results
                                .slice(0, showCount)
                                .map((result, idx) => {
                                    const sig = getScheduleSignature(result.schedule);
                                    const isSaved = savedSignatures.has(sig);
                                    const dbId = savedSignatures.get(sig);
                                    return (
                                        <ScheduleCard
                                            key={idx}
                                            result={result}
                                            rank={idx + 1}
                                            courseNameMap={courseNameMap}
                                            courseCreditsMap={courseCreditsMap}
                                            selectedCourses={selectedCourses}
                                            onSave={isSaved || profile.isGuest ? null : (name) => handleSaveSchedule(result, name)}
                                            findCoursesForGap={profile.major ? findCoursesForGap : null}
                                            onAddCourse={addCourseFromGap}
                                            showGapTip={idx === 0}
                                            guest={profile.isGuest}
                                            onUnsave={isSaved ? () => handleDeleteSavedSchedule(dbId) : null}
                                            isSaved={isSaved}
                                            initiallyCollapsed={false}
                                            isSavingSchedule={isSavingSchedule}
                                        />
                                    );
                                })}

                            {(() => {
                                const remaining = results.length;
                                return showCount < remaining && (
                                    <button className={styles.showMoreBtn} onClick={() => (showCount >= 9 ? setShowCount(remaining + 100) : setShowCount(prev => prev + 3))}>
                                        {showCount >= 9 ? `Show All Remaining (${remaining - showCount} schedules)` : `Show More (${Math.min(3, remaining - showCount)} of ${remaining - showCount})`}
                                    </button>
                                );
                            })()}
                        </div>
                    )}

                    {results && results.length === 0 && (
                        <div className={styles.noResults}>
                            <div className={styles.noResultsIcon}></div>
                            <div className={styles.noResultsTitle}>No valid schedules found</div>
                            <div className={styles.noResultsText}>
                                All {selectedCourses.length} courses could not fit into a single schedule without conflicts.
                            </div>
                            <div className={styles.noResultsButtons}>
                                <button className={styles.generateBtn} onClick={handleGenerateBestEffort} disabled={generating} style={{ width: 'auto', padding: '10px 20px', marginTop: '12px' }}>
                                    {generating ? <span className={styles.spinner}></span> : 'Generate Best Fit'}
                                </button>
                                <button className={styles.secondaryBtn} onClick={() => setResults(null)} style={{ width: 'auto', padding: '10px 20px', marginTop: '8px' }}>
                                    Modify Preferences
                                </button>
                            </div>
                            <div className={styles.noResultsHint}>
                                Best Fit will generate schedules with as many courses as possible,
                                excluding the ones that cause conflicts.
                            </div>
                        </div>
                    )}
                </main>
        </PageShell>
    );
}

// ===== SCHEDULE CARD COMPONENT =====

const TAKEN_KEY = 'coursemate_taken_courses';
const GAP_TIP_KEY = 'coursemate_gap_tip_seen';

function readTaken() {
    try { return JSON.parse(localStorage.getItem(TAKEN_KEY)) || []; } catch { return []; }
}

function ScheduleCard({ result, rank, courseNameMap, courseCreditsMap, selectedCourses, onSave, onUnsave, isSaved, initiallyCollapsed = false, isSavingSchedule = false, guest = false, findCoursesForGap = null, onAddCourse = null, showGapTip = false }) {
    const { schedule, score, warnings } = result;
    // Fill a free time: the stretch picked, what fits it, and the result whose
    // block is previewed on the grid (hover on desktop, tap on a phone).
    const [gap, setGap] = useState(null);
    const [gapResults, setGapResults] = useState(null);
    const [gapLoading, setGapLoading] = useState(false);
    const [preview, setPreview] = useState(null);
    const [gapFilter, setGapFilter] = useState('all');
    const [taken, setTaken] = useState([]);
    const [showTaken, setShowTaken] = useState(false);
    const [tipOpen, setTipOpen] = useState(false);
    useEffect(() => {
        setTaken(readTaken());
        if (showGapTip && findCoursesForGap) setTipOpen(!localStorage.getItem(GAP_TIP_KEY));
    }, [showGapTip, findCoursesForGap]);
    const dismissTip = () => { setTipOpen(false); localStorage.setItem(GAP_TIP_KEY, '1'); };

    // The day menu: before, between and after that day's classes.
    const [dayMenu, setDayMenu] = useState(null);
    useEffect(() => {
        if (!dayMenu) return undefined;
        const close = () => setDayMenu(null);
        const onKey = (e) => { if (e.key === 'Escape') close(); };
        const onDown = (e) => { if (!e.target.closest('[data-day-menu]')) close(); };
        window.addEventListener('scroll', close, true);
        window.addEventListener('resize', close);
        document.addEventListener('keydown', onKey);
        document.addEventListener('mousedown', onDown);
        return () => {
            window.removeEventListener('scroll', close, true);
            window.removeEventListener('resize', close);
            document.removeEventListener('keydown', onKey);
            document.removeEventListener('mousedown', onDown);
        };
    }, [dayMenu]);

    const pickGap = async (day, start, end) => {
        dismissTip();
        if (gap && gap.day === day && gap.start === start && gap.end === end) { setGap(null); setGapResults(null); return; }
        setGap({ day, start, end });
        setGapResults(null);
        setPreview(null);
        setGapFilter('all');
        setGapLoading(true);
        try {
            setGapResults(await findCoursesForGap(day, start, end, schedule));
        } catch (err) {
            console.error('Free time search failed:', err);
            setGapResults([]);
        } finally {
            setGapLoading(false);
        }
    };

    const toggleTaken = (courseId) => {
        const next = taken.includes(courseId) ? taken.filter(id => id !== courseId) : [...taken, courseId];
        setTaken(next);
        localStorage.setItem(TAKEN_KEY, JSON.stringify(next));
    };
    const [detailsOpen, setDetailsOpen] = useState(false);
    const [cardOpen, setCardOpen] = useState(!initiallyCollapsed);
    const [exporting, setExporting] = useState(false);
    const [copied, setCopied] = useState(false);
    const [naming, setNaming] = useState(false);
    const [saveName, setSaveName] = useState('');
    const { selectedTerm, semesters } = useSemester();
    // Carries the term's dates from Banner, which the calendar export needs.
    const termInfo = semesters?.find(s => s.term_code === selectedTerm);

    // Escape closes the naming dialog, as it does for any other dialog.
    useEffect(() => {
        if (!naming) return undefined;
        const onKey = (e) => { if (e.key === 'Escape' && !isSavingSchedule) setNaming(false); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [naming, isSavingSchedule]);

    // Compute total credit hours for this schedule
    const totalCredits = schedule.reduce((sum, group) => {
        // Use group.courseId to get the actual course selected (bypassing the basket generic ID)
        return sum + (courseCreditsMap[group.courseId] || 0);
    }, 0);

    // Collect all time blocks for the timetable
    const blocks = [];
    schedule.forEach((group) => {
        const courseIdx = selectedCourses.findIndex(c => c.course_id === (group.originalCourseId || group.courseId));
        group.sections.forEach(sec => {
            const slots = parseClassTime(sec.class_time);
            slots.forEach(slot => {
                blocks.push({
                    ...slot,
                    courseId: group.courseId,
                    courseName: courseNameMap[group.courseId] || courseNameMap[group.originalCourseId] || null,
                    sectionNum: sec.section_num,
                    crn: sec.crn || null,
                    instructor: sec.instructor || null,
                    location: sec.location || null,
                    colorIdx: courseIdx % 8,
                });
            });
        });
    });

    if (blocks.length === 0) return null;
    // The grid also spans every free-time result, so a previewed block (a
    // linked lab at 9:00, say) is drawn at its real time, never clipped.
    const spanned = [...blocks, ...(gapResults || []).flatMap(r => r.group.slots)];

    // Find which days are used
    const usedDays = new Set(spanned.map(b => b.day));
    const days = ALL_DAYS.filter(d => usedDays.has(d));

    // Find time range
    const startHour = Math.floor(Math.min(...spanned.map(b => b.start)) / 60);
    const endHour = Math.ceil(Math.max(...spanned.map(b => b.end)) / 60);
    const totalMinutes = (endHour - startHour) * 60;

    // Hour labels
    const hours = [];
    for (let h = startHour; h <= endHour; h++) hours.push(h);

    const HEADER_HEIGHT = 28;
    const PX_PER_MIN = 0.8; // scale factor
    const gridHeight = totalMinutes * PX_PER_MIN;

    // Free stretches inside the grid that a class could fit in.
    // A day's free times: up to three hours before the first class (not
    // before 8:00, when classes start), the gaps between, and up to three
    // hours after the last (not past 10 PM). Each range leaves the usual
    // 15-minute break next to a class, so 8:00 to 10:45 before an 11:00 one.
    // box is the free space it covers on the grid.
    const dayOptions = (day) => {
        const dayBlocks = blocks.filter(b => b.day === day);
        if (!findCoursesForGap || dayBlocks.length === 0) return [];
        const first = Math.min(...dayBlocks.map(b => b.start));
        const last = Math.max(...dayBlocks.map(b => b.end));
        const opts = [];
        const add = (label, start, end, boxStart, boxEnd) => {
            if (end - start >= MIN_GAP_MINUTES) opts.push({ label, start, end, boxStart, boxEnd });
        };
        add('Before your first class', Math.max(8 * 60, first - 180), first - CLASS_BREAK, -Infinity, first);
        for (const g of freeStretches(dayBlocks, first, last)) add('Between classes', g.start + CLASS_BREAK, g.end - CLASS_BREAK, g.start, g.end);
        add('After your last class', last + CLASS_BREAK, Math.min(last + 180, 22 * 60), last, Infinity);
        return opts;
    };
    // The same free times, where they have room on the grid to be clicked.
    const gapsByDay = {};
    for (const day of days) {
        gapsByDay[day] = dayOptions(day)
            .map(o => ({ ...o, top: Math.max(o.boxStart, startHour * 60), bottom: Math.min(o.boxEnd, endHour * 60) }))
            .filter(o => o.bottom - o.top >= MIN_GAP_MINUTES);
    }
    const previewResult = gapResults?.find(r => r.courseId === preview);
    const shownResults = (gapResults || []).filter(r => showTaken || !taken.includes(r.courseId));
    const hiddenCount = (gapResults || []).filter(r => taken.includes(r.courseId)).length;
    const fitCount = (gapResults || []).length - hiddenCount;
    const categoryCounts = GAP_CATEGORY_ORDER
        .map(cat => [cat, shownResults.filter(r => r.category === cat).length])
        .filter(([, n]) => n > 0);
    const visibleResults = shownResults.filter(r => gapFilter === 'all' || r.category === gapFilter);

    const colors = ['#3B82F6', '#10B981', '#F59E0B', '#EF4444', '#8B5CF6', '#EC4899', '#14B8A6', '#F97316'];
    const bgColors = [
        'rgba(59,130,246,0.15)', 'rgba(16,185,129,0.15)', 'rgba(245,158,11,0.15)', 'rgba(239,68,68,0.15)',
        'rgba(139,92,246,0.15)', 'rgba(236,72,153,0.15)', 'rgba(20,184,166,0.15)', 'rgba(249,115,22,0.15)',
    ];

    // Full sections do not stop a schedule being built -- it is a plan, and a
    // seat may free up -- but burying that in a badge inside a collapsed
    // details panel means nobody sees it until registration day.
    const fullSections = schedule
        .flatMap(group => group.sections)
        .filter(sec => {
            const seats = seatStatus(sec);
            return seats && seats.tone === 'full';
        });

    const scheduleTitle = Number.isInteger(rank) ? `Schedule #${rank}` : String(rank);
    // Everything the downloadable sheet shows. Sections come along too, so one
    // with no set time, which has no block on the grid, still gets a mention.
    const exportData = {
        termCode: selectedTerm,
        termName: termInfo?.name,
        blocks,
        entries: schedule.flatMap(group => group.sections.filter(sec => !sec.isMissing).map(sec => ({
            courseId: sec.course_id,
            courseName: courseNameMap[sec.course_id] || courseNameMap[group.courseId] || null,
            sectionNum: sec.section_num,
            classTime: sec.class_time,
        }))),
    };
    const pngFileName = `coursemate-${scheduleTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'schedule'}.png`;

    const handleExportPng = async () => {
        setExporting(true);
        try {
            await downloadSchedulePng({ ...exportData, title: scheduleTitle, fileName: pngFileName });
        } catch (err) {
            console.error('PNG export failed:', err);
            window.alert('Could not create the image. Please try again.');
        } finally {
            setExporting(false);
        }
    };

    const handleExportIcs = () => {
        const ok = downloadScheduleIcs({
            blocks,
            term: {
                name: termInfo?.name,
                classesStart: termInfo?.classes_start,
                classesEnd: termInfo?.classes_end,
                noClassDates: termInfo?.no_class_dates,
            },
            fileName: pngFileName.replace(/\.png$/, '.ics'),
        });
        if (!ok) window.alert('This semester has no class dates yet, so a calendar file cannot be made.');
    };

    const handleCopyPng = async () => {
        setExporting(true);
        try {
            const result = await copySchedulePng(exportData);
            // Firefox and plain HTTP have no image clipboard; the image is
            // still worth having, so it downloads instead.
            if (result === 'copied') {
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
            } else {
                await downloadSchedulePng({ ...exportData, title: scheduleTitle, fileName: pngFileName });
            }
        } catch (err) {
            console.error('PNG copy failed:', err);
            window.alert('Could not copy the image. Please try again.');
        } finally {
            setExporting(false);
        }
    };

    return (
        <div className={styles.scheduleCard}>
            <div className={styles.scheduleCardHeader} onClick={() => setCardOpen(!cardOpen)} style={{ cursor: 'pointer', userSelect: 'none' }}>
                <span className={styles.scheduleRank}>
                    <span style={{ display: 'inline-block', width: '16px', textAlign: 'center', marginRight: '6px', transform: cardOpen ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform 0.2s', fontSize: '12px' }}>▶</span>
                    {Number.isInteger(rank) ? `Schedule #${rank}` : rank}
                </span>
                <div className={styles.scheduleCardMeta}>
                    {totalCredits > 0 && <span className={styles.scheduleCredits}>{totalCredits} cr</span>}
                    <span className={styles.scheduleScore}>Score: {Math.round(score)}</span>
                    {termInfo?.classes_start && termInfo?.classes_end && (
                        <button
                            type="button"
                            className={styles.exportBtn}
                            onClick={(e) => { e.stopPropagation(); handleExportIcs(); }}
                            title="Add to a calendar"
                            aria-label="Download this schedule as a calendar file"
                        >
                            <CalendarPlusIcon width={15} height={15} />
                        </button>
                    )}
                    <button
                        type="button"
                        className={`${styles.exportBtn} ${copied ? styles.exportBtnDone : ''}`}
                        onClick={(e) => { e.stopPropagation(); handleCopyPng(); }}
                        disabled={exporting}
                        title={copied ? 'Copied' : 'Copy as an image'}
                        aria-label="Copy this schedule as an image"
                    >
                        {copied ? <CheckIcon width={15} height={15} /> : <CopyIcon width={15} height={15} />}
                    </button>
                    <button
                        type="button"
                        className={styles.exportBtn}
                        onClick={(e) => { e.stopPropagation(); handleExportPng(); }}
                        disabled={exporting}
                        title="Export as PNG"
                        aria-label="Export this schedule as a PNG"
                    >
                        <DownloadIcon width={15} height={15} />
                    </button>
                </div>
            </div>

            {cardOpen && (<>
                {fullSections.length > 0 && (
                    <div className={styles.fullWarning}>
                        Full: {fullSections.map(sec => `${courseNameMap[sec.course_id] || sec.course_id} ${sec.section_num}`).join(', ')}
                    </div>
                )}
                {result.xorSelected && (() => {
                    let displayName = result.xorSelected.name;
                    let displayId = result.xorSelected.id;
                    // For baskets, find the actual course from the schedule
                    if (result.xorSelected.id.startsWith('BASKET_')) {
                        const basketGroup = schedule.find(g => g.originalCourseId === result.xorSelected.id);
                        if (basketGroup) {
                            displayId = basketGroup.courseId;
                            displayName = courseNameMap[basketGroup.courseId] || displayId;
                        }
                    }
                    return (
                        <div className={styles.xorSelectedInfo}>
                            Includes: {displayName} ({displayId})
                        </div>
                    );
                })()}

                {result.addedNote && <div className={styles.xorSelectedInfo}>{result.addedNote}</div>}

                {warnings.length > 0 && (
                    <div className={styles.prefWarnings}>
                        {warnings.map((w, i) => <span key={i} className={styles.prefWarning}>{w}</span>)}
                    </div>
                )}

                <div className={styles.timetable}>
                    <div className={styles.ttContainer} style={{ height: gridHeight + HEADER_HEIGHT }}>
                        {/* Time axis labels */}
                        <div className={styles.ttTimeAxis} style={{ height: gridHeight, top: HEADER_HEIGHT }}>
                            {hours.map(h => (
                                <div key={h} className={styles.ttTimeLabel} style={{ top: (h - startHour) * 60 * PX_PER_MIN }}>
                                    {formatTimeShort(h * 60)}
                                </div>
                            ))}
                        </div>

                        {/* Day columns */}
                        <div className={styles.ttColumns}>
                            {days.map(day => (
                                <div key={day} className={styles.ttColumn}>
                                    {dayOptions(day).length > 0 ? (
                                        <button
                                            type="button"
                                            data-day-menu
                                            className={`${styles.ttDayHeader} ${styles.ttDayHeaderBtn} ${dayMenu?.day === day ? styles.ttDayHeaderOpen : ''}`}
                                            aria-haspopup="menu"
                                            aria-expanded={dayMenu?.day === day}
                                            aria-label={`Find a course on ${day}`}
                                            onClick={(e) => {
                                                if (dayMenu?.day === day) { setDayMenu(null); return; }
                                                const r = e.currentTarget.getBoundingClientRect();
                                                setDayMenu({ day, top: r.bottom + 6, left: Math.min(Math.max(r.left + r.width / 2, 120), window.innerWidth - 120) });
                                            }}
                                        >
                                            {day}<span className={styles.ttDayPlus} aria-hidden="true">+</span>
                                        </button>
                                    ) : (
                                        <div className={styles.ttDayHeader}>{day}</div>
                                    )}
                                    <div className={styles.ttDayBody} style={{ height: gridHeight }}>
                                        {/* Hour grid lines */}
                                        {hours.slice(0, -1).map(h => (
                                            <div key={`h-${h}`} className={styles.ttGridLine} style={{ top: (h - startHour) * 60 * PX_PER_MIN }} />
                                        ))}

                                        {/* Half hour grid lines */}
                                        {hours.slice(0, -1).map(h => (
                                            <div key={`half-${h}`} className={`${styles.ttGridLine} ${styles.ttGridLineHalf}`} style={{ top: ((h - startHour) * 60 + 30) * PX_PER_MIN }} />
                                        ))}

                                        {/* Class blocks */}
                                        {blocks
                                            .filter(b => b.day === day)
                                            .map((block, bi) => {
                                                const top = (block.start - startHour * 60) * PX_PER_MIN;
                                                const height = (block.end - block.start) * PX_PER_MIN;
                                                // Course and section take two lines (about 30px with
                                                // padding); the name gets whatever whole lines remain,
                                                // so nothing is ever sliced through the middle.
                                                const nameLines = Math.floor((height - 30) / 11);
                                                const tint = bgColors[block.colorIdx];
                                                return (
                                                    <div
                                                        key={bi}
                                                        className={styles.ttBlock}
                                                        title={`${block.courseId}${block.courseName ? ` ${block.courseName}` : ''}, section ${block.sectionNum}`}
                                                        style={{
                                                            top,
                                                            height,
                                                            // The tint over a solid base, so nothing behind the
                                                            // block shows through its text.
                                                            background: `linear-gradient(${tint}, ${tint}), var(--bg-secondary)`,
                                                            borderLeftColor: colors[block.colorIdx],
                                                            color: colors[block.colorIdx],
                                                        }}
                                                    >
                                                        <span className={styles.ttBlockCourse}>{block.courseId}</span>
                                                        {block.courseName && nameLines > 0 && (
                                                            <span className={styles.ttBlockName} style={{ WebkitLineClamp: nameLines }}>{block.courseName}</span>
                                                        )}
                                                        {height >= 24 && <span className={styles.ttBlockSection}>{block.sectionNum}</span>}
                                                    </div>
                                                );
                                            })}

                                        {/* Free time: invisible until hovered (or tapped). */}
                                        {(gapsByDay[day] || []).map(g => {
                                            const active = gap && gap.day === day && gap.start === g.start && gap.end === g.end;
                                            return (
                                                <button
                                                    key={`gap-${g.start}`}
                                                    type="button"
                                                    className={`${styles.ttGap} ${active ? styles.ttGapActive : ''} ${active && previewResult ? styles.ttGapPreviewing : ''}`}
                                                    style={{ top: (g.top - startHour * 60) * PX_PER_MIN, height: (g.bottom - g.top) * PX_PER_MIN }}
                                                    onClick={() => pickGap(day, g.start, g.end)}
                                                    aria-label={`Find a course for ${day} ${formatTime(g.start)} to ${formatTime(g.end)}`}
                                                    aria-pressed={!!active}
                                                >
                                                    <span className={styles.ttGapLabel}>
                                                        <span>+ Find a course</span>
                                                        <span className={styles.ttGapRange}>{formatClock(g.start)}-{formatClock(g.end)}</span>
                                                    </span>
                                                </button>
                                            );
                                        })}

                                        {previewResult && previewResult.group.slots.filter(sl => sl.day === day).map(sl => (
                                            <div
                                                key={`ghost-${sl.start}`}
                                                className={styles.ttGhost}
                                                style={{ top: (sl.start - startHour * 60) * PX_PER_MIN, height: (sl.end - sl.start) * PX_PER_MIN }}
                                            >
                                                <span className={styles.ttBlockCourse}>{previewResult.courseId}</span>
                                                <span>{formatClock(sl.start)}-{formatClock(sl.end)}</span>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>

                {dayMenu && createPortal(
                    <div data-day-menu role="menu" className={styles.dayMenu} style={{ top: dayMenu.top, left: dayMenu.left }}>
                        <div className={styles.dayMenuTitle}>Find a course on {dayMenu.day}</div>
                        {dayOptions(dayMenu.day).map(o => (
                            <button
                                key={o.start}
                                type="button"
                                role="menuitem"
                                className={styles.dayMenuItem}
                                onClick={() => {
                                    setDayMenu(null);
                                    if (!(gap && gap.day === dayMenu.day && gap.start === o.start && gap.end === o.end)) pickGap(dayMenu.day, o.start, o.end);
                                }}
                            >
                                <span>{o.label}</span>
                                <strong>{formatTime(o.start)} to {formatTime(o.end)}</strong>
                            </button>
                        ))}
                    </div>,
                    document.body,
                )}

                {tipOpen && (
                    <div className={styles.gapTip}>
                        <span>New: tap a day to find a course before, between or after your classes.</span>
                        <button type="button" onClick={dismissTip}>Got it</button>
                    </div>
                )}

                {gap && (
                    <div className={styles.gapPanel}>
                        <div className={styles.gapHeader}>
                            <div className={styles.gapDayTile} aria-hidden="true">{gap.day}</div>
                            <div className={styles.gapHeadText}>
                                <div className={styles.gapTitle}>
                                    {formatTime(gap.start)} <span>to</span> {formatTime(gap.end)}
                                </div>
                                <div className={styles.gapSub}>
                                    <span className={styles.gapFree}>{formatLength(gap.end - gap.start)} free</span>
                                    {gapLoading ? 'Looking through your study plan...'
                                        : fitCount > 0
                                            ? `${fitCount} course${fitCount === 1 ? '' : 's'} from your plan fit here`
                                            : 'Nothing from your study plan fits here'}
                                </div>
                            </div>
                            <button type="button" className={styles.gapClose} onClick={() => { setGap(null); setGapResults(null); setPreview(null); }} aria-label="Close">×</button>
                        </div>

                        {gapLoading && (
                            <div className={styles.gapGrid}>
                                {[0, 1, 2].map(i => <div key={i} className={styles.gapSkeleton} />)}
                            </div>
                        )}

                        {!gapLoading && categoryCounts.length > 1 && (
                            <div className={styles.gapFilters} role="group" aria-label="Show">
                                {[['all', shownResults.length], ...categoryCounts].map(([cat, n]) => (
                                    <button
                                        key={cat}
                                        type="button"
                                        className={`${styles.gapChip} ${gapFilter === cat ? styles.gapChipOn : ''}`}
                                        aria-pressed={gapFilter === cat}
                                        onClick={() => setGapFilter(cat)}
                                    >
                                        {cat === 'all' ? 'All' : GAP_CATEGORY_LABEL[cat] || cat} <span>{n}</span>
                                    </button>
                                ))}
                            </div>
                        )}

                        {!gapLoading && visibleResults.length > 0 && (
                            <div className={styles.gapGrid}>
                                {visibleResults.map(r => {
                                    const isTaken = taken.includes(r.courseId);
                                    const isAdded = selectedCourses.some(c => c.course_id === r.courseId);
                                    const inGap = r.group.slots.filter(sl => sl.day === gap.day && sl.start >= gap.start && sl.end <= gap.end);
                                    const main = inGap[0];
                                    return (
                                        <div
                                            key={r.courseId}
                                            className={`${styles.gapItem} ${preview === r.courseId ? styles.gapItemActive : ''} ${isTaken ? styles.gapItemTaken : ''}`}
                                            onMouseEnter={() => setPreview(r.courseId)}
                                            onMouseLeave={() => setPreview(p => (p === r.courseId ? null : p))}
                                            onClick={() => setPreview(r.courseId)}
                                        >
                                            <div className={styles.gapItemTop}>
                                                <span className={styles.gapItemId}>{r.courseId}</span>
                                                <span className={styles.gapCat}>{GAP_CATEGORY_LABEL[r.category] || r.category}</span>
                                                <span className={styles.gapLen}>{formatLength(main.end - main.start)}</span>
                                            </div>
                                            <div className={styles.gapItemName}>{r.name}</div>

                                            <div className={styles.gapItemMeta}>
                                                {r.group.sections.map(sec => {
                                                    const seats = seatStatus(sec);
                                                    return (
                                                        <div key={sec.crn} className={styles.gapSection}>
                                                            <span className={styles.gapSecNum}>{sec.section_num}</span>
                                                            <span className={styles.gapSecTime}>{sec.class_time}</span>
                                                            {seats && <span className={`${styles.gapSeats} ${styles[`seats_${seats.tone}`]}`}>{seats.detail}</span>}
                                                            {sec.instructor && <span className={styles.gapSecProf}>{sec.instructor}</span>}
                                                        </div>
                                                    );
                                                })}
                                                {r.others > 0 && <span className={styles.gapMore}>+ {r.others} more section{r.others === 1 ? '' : 's'} fit here too</span>}
                                            </div>
                                            {r.notes.map(n => <div key={n} className={styles.gapNote}>{n}</div>)}
                                            <div className={styles.gapActions}>
                                                <button type="button" className={styles.gapBtn} onClick={(e) => { e.stopPropagation(); toggleTaken(r.courseId); }}>
                                                    {isTaken ? 'Not taken' : "I've taken this"}
                                                </button>
                                                <button
                                                    type="button"
                                                    className={`${styles.gapBtn} ${isAdded ? styles.gapBtnDone : styles.gapBtnPrimary}`}
                                                    disabled={isAdded}
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        onAddCourse(
                                                            { course_id: r.courseId, name: r.name, credit_hours: r.credits },
                                                            { schedule: [...schedule, r.group], score, note: `Added ${r.name} (${r.courseId})` },
                                                        );
                                                    }}
                                                >
                                                    {isAdded ? 'In your cart' : '+ Add to cart'}
                                                </button>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}

                        {!gapLoading && hiddenCount > 0 && (
                            <div className={styles.gapFoot}>
                                {hiddenCount > 0 && (
                                    <span>
                                        {hiddenCount} you marked as taken {hiddenCount === 1 ? 'is' : 'are'} {showTaken ? 'shown' : 'hidden'}.{' '}
                                        <button type="button" onClick={() => setShowTaken(v => !v)}>{showTaken ? 'Hide' : 'Show'}</button>
                                    </span>
                                )}
                            </div>
                        )}
                    </div>
                )}

                {/* Section details (collapsible) */}
                <div
                    className={styles.detailsToggle}
                    onClick={() => setDetailsOpen(prev => !prev)}
                >
                    {detailsOpen ? 'Hide details' : 'Show details'}
                </div>
                {detailsOpen && (
                    <div className={styles.scheduleDetails}>
                        {schedule.map((group) => {
                            const courseIdx = selectedCourses.findIndex(c => c.course_id === (group.originalCourseId || group.courseId));
                            return group.sections.map((sec, secIdx) => (
                                <div key={sec.crn || `${sec.course_id}-${sec.section_num}-${secIdx}`} className={styles.detailRow}>
                                    <div className={styles.detailColorBar} style={{ background: colors[courseIdx % 8] }}></div>
                                    <div className={styles.detailContent}>
                                        <div className={styles.detailHeader}>
                                            <span className={styles.detailCourseName}>{courseNameMap[sec.course_id] || sec.course_id}</span>
                                        </div>
                                        <div className={styles.detailMeta}>
                                            <span className={styles.detailSection}>{sec.section_num}</span>
                                            {sec.crn && (
                                                <>
                                                    <span className={styles.detailSep}>•</span>
                                                    <span className={styles.detailCrn}>CRN {sec.crn}</span>
                                                </>
                                            )}
                                            {(() => {
                                                const seats = seatStatus(sec);
                                                return seats ? (
                                                    <>
                                                        <span className={styles.detailSep}>•</span>
                                                        <span
                                                            className={`${styles.detailSeats} ${styles[`seats_${seats.tone}`]}`}
                                                            title={seats.title}
                                                        >
                                                            {seats.detail}
                                                        </span>
                                                    </>
                                                ) : null;
                                            })()}
                                            <span className={styles.detailSep}>•</span>
                                            <span className={styles.detailTime}>{sec.class_time}</span>
                                            {sec.instructor && (
                                                <>
                                                    <span className={styles.detailSep}>•</span>
                                                    <span className={styles.detailProf}>{sec.instructor}</span>
                                                </>
                                            )}
                                            {sec.location && (
                                                <>
                                                    <span className={styles.detailSep}>•</span>
                                                    <RoomLink room={sec.location} className={styles.detailRoom} />
                                                </>
                                            )}
                                        </div>
                                    </div>
                                    {/* Its own column at the row's right edge, beside both lines: up in
                                        the title line it sat right above the room's Map button. */}
                                    {isSaved && (
                                        <a className={styles.requestLink} href={`/post?type=request&course=${sec.course_id}&section=${sec.section_num}`}>Request</a>
                                    )}
                                </div>
                            ));
                        })}
                    </div>
                )}

                {onSave && !isSaved && (
                    <div className={styles.saveFooter}>
                        <button className={styles.saveBtn} onClick={() => setNaming(true)} disabled={isSavingSchedule}>
                            Save Schedule
                        </button>
                    </div>
                )}

                {guest && (
                    <div className={styles.saveFooter}>
                        <button type="button" className={`${styles.unsaveBtn} ${styles.lockedSaveBtn}`} onClick={refuse} aria-disabled="true">
                            <LockIcon width={14} height={14} />
                            Save Schedule
                        </button>
                    </div>
                )}

                {/* Three saved schedules all called "Saved schedule 2" help nobody,
                    so saving asks what to call this one. A dialog, because the
                    same question sat in the footer unnoticed. */}
                {/* Through a portal: the card's own blur would otherwise pin the
                    dialog inside the card instead of over the page. */}
                {naming && createPortal((
                    <div
                        className={styles.saveDialogBackdrop}
                        role="dialog"
                        aria-modal="true"
                        aria-label="Name this schedule"
                        onClick={() => !isSavingSchedule && setNaming(false)}
                    >
                        <form
                            className={styles.saveDialog}
                            onClick={(e) => e.stopPropagation()}
                            onSubmit={async (e) => {
                                e.preventDefault();
                                await onSave(saveName);
                                setNaming(false);
                            }}
                        >
                            <h3 className={styles.saveDialogTitle}>Name this schedule</h3>
                            <input
                                className={styles.saveNameInput}
                                value={saveName}
                                onChange={(e) => setSaveName(e.target.value)}
                                placeholder={`e.g. ${scheduleTitle}`}
                                maxLength={60}
                                autoFocus
                                disabled={isSavingSchedule}
                            />
                            <div className={styles.saveDialogActions}>
                                <button type="button" className={styles.unsaveBtn} onClick={() => setNaming(false)} disabled={isSavingSchedule}>
                                    Cancel
                                </button>
                                <button type="submit" className={styles.saveBtn} disabled={isSavingSchedule || !saveName.trim()}>
                                    {isSavingSchedule ? <span className={styles.spinner} style={{ width: 14, height: 14, borderWidth: 2, borderColor: '#fff', borderTopColor: 'transparent' }}></span> : 'Save'}
                                </button>
                            </div>
                        </form>
                    </div>
                ), document.body)}

                {isSaved && onUnsave && (
                    <div className={styles.saveFooter}>
                        <button className={styles.unsaveBtn} onClick={onUnsave} disabled={isSavingSchedule} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px' }}>
                            Unsave
                        </button>
                    </div>
                )}
            </>)}
        </div>
    );
}
