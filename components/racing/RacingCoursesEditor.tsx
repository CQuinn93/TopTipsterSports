import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useTheme } from '@/contexts/ThemeContext';
import { useAuth } from '@/contexts/AuthContext';
import { clearAvailableRacesCache } from '@/lib/availableRacesCache';
import { clearSelectionsBulkCache } from '@/lib/selectionsBulkCache';
import { displayRacingCourseName, formatCourseList, RACING_COURSES } from '@/lib/racingCourses';
import {
  racingCoursesErrorMessage,
  racingGetCompetitionCourses,
  racingSetCompetitionCourses,
} from '@/lib/racingAdminApi';

function notify(title: string, message: string) {
  if (Platform.OS === 'web') window.alert(`${title}\n\n${message}`);
  else Alert.alert(title, message);
}

/** Organiser control: add or remove the courses (meetings) in a competition. */
export function RacingCoursesEditor({ competitionId }: { competitionId: string }) {
  const theme = useTheme();
  const { userId } = useAuth();
  const [saved, setSaved] = useState<string[] | null>(null);
  const [draft, setDraft] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const courses = await racingGetCompetitionCourses(competitionId);
      setSaved(courses);
      setDraft(courses);
    } catch {
      setLoadFailed(true);
    }
  }, [competitionId]);

  useEffect(() => {
    void load();
  }, [load]);

  const added = draft.filter((c) => !saved?.includes(c));
  const removed = (saved ?? []).filter((c) => !draft.includes(c));
  const query = search.trim().toLowerCase();
  const matches = query
    ? RACING_COURSES.filter((c) => c.toLowerCase().includes(query) && !draft.includes(c))
    : [];

  const save = async () => {
    setSaving(true);
    try {
      const res = await racingSetCompetitionCourses(competitionId, draft);
      if (!res.success) {
        notify('Meetings', racingCoursesErrorMessage(res.error, res.course));
        return;
      }
      if (userId) {
        await Promise.all([clearAvailableRacesCache(userId), clearSelectionsBulkCache(userId)]);
      }
      setSaved(draft);
      setSearch('');
      notify('Saved', `Meetings: ${formatCourseList(draft)}.`);
    } catch (e) {
      notify('Meetings', e instanceof Error ? e.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  };

  const onSave = () => {
    if (removed.length === 0) {
      void save();
      return;
    }
    const title = `Remove ${formatCourseList(removed)}?`;
    const message = 'Any picks players have already made there will be deleted.';
    if (Platform.OS === 'web') {
      if (window.confirm(`${title}\n\n${message}`)) void save();
      return;
    }
    Alert.alert(title, message, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => void save() },
    ]);
  };

  const styles = useMemo(
    () =>
      StyleSheet.create({
        card: {
          backgroundColor: theme.colors.surface,
          borderRadius: theme.radius.md,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          padding: theme.spacing.md,
          gap: theme.spacing.sm,
        },
        label: {
          fontFamily: theme.fontFamily.baiMedium,
          fontSize: 11,
          letterSpacing: 1.2,
          textTransform: 'uppercase',
          color: theme.colors.textMuted,
        },
        hint: { fontFamily: theme.fontFamily.baiLight, fontSize: 12, color: theme.colors.textMuted },
        chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
        chip: {
          paddingVertical: 8,
          paddingHorizontal: 12,
          borderRadius: theme.radius.sm,
          borderWidth: 1,
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.accentMuted,
        },
        chipText: { fontFamily: theme.fontFamily.baiMedium, fontSize: 13, color: theme.colors.accent },
        input: {
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          borderRadius: theme.radius.sm,
          paddingHorizontal: theme.spacing.md,
          paddingVertical: 10,
          fontFamily: theme.fontFamily.baiMedium,
          fontSize: 14,
          color: theme.colors.text,
          backgroundColor: theme.colors.background,
        },
        results: { maxHeight: 200 },
        result: {
          paddingVertical: 11,
          paddingHorizontal: theme.spacing.md,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.border,
        },
        resultText: { fontFamily: theme.fontFamily.baiMedium, fontSize: 14, color: theme.colors.text },
        save: {
          alignSelf: 'flex-start',
          paddingVertical: 7,
          paddingHorizontal: 12,
          borderRadius: theme.radius.sm,
          borderWidth: 1,
          borderColor: theme.colors.accent,
        },
        saveDisabled: { opacity: 0.45 },
      }),
    [theme]
  );

  const canSave = !saving && draft.length > 0 && added.length + removed.length > 0;

  return (
    <View style={styles.card}>
      <Text style={styles.label}>Meetings</Text>
      {loadFailed ? (
        <Pressable onPress={() => void load()} accessibilityRole="button">
          <Text style={styles.chipText}>Could not load meetings. Tap to retry.</Text>
        </Pressable>
      ) : saved === null ? (
        <ActivityIndicator size="small" color={theme.colors.accent} />
      ) : (
        <>
          <View style={styles.chips}>
            {draft.map((course) => (
              <Pressable
                key={course}
                style={styles.chip}
                onPress={() => setDraft((prev) => prev.filter((c) => c !== course))}
                disabled={saving}
                accessibilityRole="button"
                accessibilityLabel={`Remove ${displayRacingCourseName(course)}`}
              >
                <Text style={styles.chipText}>{displayRacingCourseName(course)} ✕</Text>
              </Pressable>
            ))}
          </View>
          {draft.length === 0 ? <Text style={styles.hint}>Add at least one course.</Text> : null}
          <TextInput
            style={styles.input}
            value={search}
            onChangeText={setSearch}
            placeholder="Search for a course to add"
            placeholderTextColor={theme.colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!saving}
          />
          {query ? (
            <ScrollView style={styles.results} nestedScrollEnabled keyboardShouldPersistTaps="handled">
              {matches.length === 0 ? <Text style={styles.hint}>No courses to add.</Text> : null}
              {matches.map((course) => (
                <Pressable
                  key={course}
                  style={styles.result}
                  onPress={() => {
                    setDraft((prev) => [...prev, course]);
                    setSearch('');
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`Add ${course}`}
                >
                  <Text style={styles.resultText}>{course}</Text>
                </Pressable>
              ))}
            </ScrollView>
          ) : null}
          <Text style={styles.hint}>
            Racecards load the evening before, so add tomorrow’s meetings by 5pm. If a meeting is
            added to a day that’s still open, players who locked in early are unlocked so they can
            pick it.
          </Text>
          <Pressable
            style={[styles.save, !canSave && styles.saveDisabled]}
            onPress={onSave}
            disabled={!canSave}
            accessibilityRole="button"
          >
            {saving ? (
              <ActivityIndicator size="small" color={theme.colors.accent} />
            ) : (
              <Text style={styles.chipText}>Save meetings</Text>
            )}
          </Pressable>
        </>
      )}
    </View>
  );
}
