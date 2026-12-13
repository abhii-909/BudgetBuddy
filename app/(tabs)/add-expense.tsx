import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { CustomButton } from "../../components/CustomButton";
import { Header } from "../../components/Header";
import { OfflineBanner } from "../../components/OfflineNotice";
import { useAuth } from "../../src/hooks/useAuth";
import {
  getUserGroups,
  getGroupMembers,
  type Group,
  type MemberProfile
} from "../../src/services/groupService";
import { getExpenseDetails } from "../../src/services/expenseService";
import {
  addExpenseWithSplits,
  createLocalPendingExpenseWithSplits,
  getExpenseSplitsWithProfiles,
  hasConfirmedSettlements,
  updateExpenseWithSplits,
  type AddExpenseResult
} from "../../src/services/splitService";
import { isLocalPendingId, isUnsyncedExpenseStatus } from "../../src/db";
import { useTheme } from "../../src/hooks/useTheme";
import { ColorTheme } from "../../src/constants/theme";

type GroupWithMembers = Group & {
  group_members?: { user_id: string }[];
};

function buildSeededMembers(group: GroupWithMembers | null): MemberProfile[] {
  if (!group?.group_members || group.group_members.length === 0) return [];
  const seen = new Set<string>();
  const seeded: MemberProfile[] = [];
  for (const m of group.group_members) {
    if (typeof m?.user_id === "string" && m.user_id.trim() && !seen.has(m.user_id)) {
      seen.add(m.user_id);
      seeded.push({
        user_id: m.user_id,
        joined_at: "",
        profiles: null
      });
    }
  }
  return seeded;
}

export default function AddExpenseScreen() {
  const { groupId, expenseId } = useLocalSearchParams<{ groupId: string; expenseId: string }>();
  const {
    user,
    session,
    isOffline,
    isReadOnlyOffline,
    isSessionExpiredOffline,
    canCreateOfflineExpense,
    retryAuth,
    markOffline
  } = useAuth();
  const allowRemote = Boolean(session && !isOffline);
  const { theme } = useTheme();
  const styles = getStyles(theme);
  const isEditMode = !!expenseId;
  const isPendingExpense = isEditMode && isLocalPendingId(expenseId);
  const isOfflineCreateMode = isOffline && !isEditMode && canCreateOfflineExpense;
  const savingRef = useRef(false);
  const initialRequestIdRef = useRef(0);
  const membersRequestIdRef = useRef(0);

  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState("");
  const [selectedGroup, setSelectedGroup] = useState<GroupWithMembers | null>(null);
  const selectedGroupRef = useRef<GroupWithMembers | null>(null);
  selectedGroupRef.current = selectedGroup;
  const [notes, setNotes] = useState("");
  const [splitEqually, setSplitEqually] = useState(true);

  const [groupMembers, setGroupMembers] = useState<MemberProfile[]>([]);
  const [selectedParticipants, setSelectedParticipants] = useState<string[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);

  const [groups, setGroups] = useState<GroupWithMembers[]>([]);
  const [loadingGroups, setLoadingGroups] = useState(true);
  const [saving, setSaving] = useState(false);
  const [showGroupModal, setShowGroupModal] = useState(false);
  const [isEditingBlocked, setIsEditingBlocked] = useState(false);
  const [loadingExpense, setLoadingExpense] = useState(false);

  useEffect(() => {
    if (!user) return;
    let isCancelled = false;
    const requestId = ++initialRequestIdRef.current;

    const fetchInitialData = async () => {
      if (!isEditMode) {
        setIsEditingBlocked(false);
        setLoadingExpense(false);
      }

      setLoadingGroups(true);
      const groupsRes = await getUserGroups(user.id, { allowRemote });
      if (isCancelled || requestId !== initialRequestIdRef.current) return;

      setLoadingGroups(false);
      if (groupsRes.isNetworkError) {
        markOffline(true);
      }

      const { data: groupsData, error: groupsError } = groupsRes;
      let currentGroup: GroupWithMembers | null = null;

      if (!groupsError && groupsData) {
        setGroups(groupsData);

        if (groupId) {
          const matched = groupsData.find((g) => g.id === groupId);
          if (matched) {
            currentGroup = matched;
            selectedGroupRef.current = matched;
            setSelectedGroup(matched);
            if (!isEditMode) {
              const effectiveAllowRemote = allowRemote && !groupsRes.isNetworkError;
              const seeded = buildSeededMembers(matched);
              if (!effectiveAllowRemote && seeded.length > 0) {
                setGroupMembers(seeded);
                setSelectedParticipants(seeded.map((m) => m.user_id));
                setLoadingMembers(false);
              } else {
                setGroupMembers([]);
                setSelectedParticipants([]);
                setLoadingMembers(true);
              }
            }
          }
        }
      }

      if (isEditMode && expenseId) {
        setLoadingExpense(true);
        const remoteEditAllowed = allowRemote && !isLocalPendingId(expenseId);
        const [expenseRes, splitsRes] = await Promise.all([
          getExpenseDetails(expenseId, { allowRemote: remoteEditAllowed, accountId: user.id }),
          getExpenseSplitsWithProfiles(expenseId, { allowRemote: remoteEditAllowed, accountId: user.id })
        ]);
        if (isCancelled || requestId !== initialRequestIdRef.current) return;

        setLoadingExpense(false);
        if (expenseRes.isNetworkError || splitsRes.isNetworkError) {
          markOffline(true);
        }

        if (isLocalPendingId(expenseId) || isUnsyncedExpenseStatus(expenseRes.data?.sync_status)) {
          setIsEditingBlocked(true);
        }

        if (expenseRes.data) {
          const exp = expenseRes.data;
          setTitle(exp.title);
          setAmount(exp.amount.toString());
          setNotes(exp.notes || "");

          if (groupsData) {
            const matched = groupsData.find((g) => g.id === exp.group_id);
            if (matched) {
              currentGroup = matched;
              selectedGroupRef.current = matched;
              setSelectedGroup(matched);
            }
          }

          if (currentGroup) {
            setLoadingMembers(true);
            const membersRes = await getGroupMembers(currentGroup.id, {
              allowRemote: remoteEditAllowed,
              accountId: user.id
            });
            if (isCancelled || requestId !== initialRequestIdRef.current) return;

            setLoadingMembers(false);
            if (membersRes.isNetworkError) {
              markOffline(true);
            }

            if (membersRes.data) {
              setGroupMembers(membersRes.data);

              if (splitsRes.data) {
                const participantIds = splitsRes.data.map((s) => s.user_id);
                setSelectedParticipants(participantIds);

                const isEquallySplit =
                  membersRes.data.length === participantIds.length &&
                  membersRes.data.every((m) => participantIds.includes(m.user_id));
                setSplitEqually(isEquallySplit);
              }
            }

            if (remoteEditAllowed && !membersRes.isNetworkError) {
              const { hasConfirmed } = await hasConfirmedSettlements(currentGroup.id);
              if (isCancelled || requestId !== initialRequestIdRef.current) return;
              if (hasConfirmed) {
                setIsEditingBlocked(true);
              }
            }
          }
        }
      }
    };

    void fetchInitialData();

    return () => {
      isCancelled = true;
    };
  }, [user, groupId, expenseId, allowRemote, isEditMode, markOffline]);

  useEffect(() => {
    const targetGroup = selectedGroupRef.current;
    if (isEditMode || !targetGroup) return;

    let isCancelled = false;
    const requestId = ++membersRequestIdRef.current;
    const targetGroupId = targetGroup.id;
    const seededMembers = buildSeededMembers(targetGroup);

    const fetchMembers = async () => {
      // Seed immediately from cached group_members when offline to avoid blocking unnecessarily
      if (!allowRemote && seededMembers.length > 0) {
        const seededIds = seededMembers.map((m) => m.user_id);
        setGroupMembers(seededMembers);
        setSelectedParticipants(seededIds);
        setLoadingMembers(false);

        const membersRes = await getGroupMembers(targetGroupId, {
          allowRemote: false,
          accountId: user?.id
        });
        if (isCancelled || requestId !== membersRequestIdRef.current) return;

        if (!membersRes.error && membersRes.data && membersRes.data.length > 0) {
          setGroupMembers(membersRes.data);
        }
        return;
      }

      setGroupMembers([]);
      setSelectedParticipants([]);
      setLoadingMembers(true);

      const membersRes = await getGroupMembers(targetGroupId, {
        allowRemote,
        accountId: user?.id
      });
      if (isCancelled || requestId !== membersRequestIdRef.current) return;

      setLoadingMembers(false);
      if (membersRes.isNetworkError) {
        markOffline(true);
      }

      if (!membersRes.error && membersRes.data) {
        setGroupMembers(membersRes.data);
        setSelectedParticipants(membersRes.data.map((m) => m.user_id));
      } else if (seededMembers.length > 0) {
        setGroupMembers(seededMembers);
        setSelectedParticipants(seededMembers.map((m) => m.user_id));
      } else {
        setGroupMembers([]);
        setSelectedParticipants([]);
      }
    };

    void fetchMembers();

    return () => {
      isCancelled = true;
    };
  }, [selectedGroup?.id, allowRemote, user?.id, isEditMode, markOffline]);

  const showNotice = (alertTitle: string, message: string) => {
    if (Platform.OS === "web") {
      window.alert(`${alertTitle}\n\n${message}`);
      return;
    }
    Alert.alert(alertTitle, message);
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    if (loadingGroups || loadingMembers) {
      showNotice("Please Wait", "Group members are still loading. Please try again in a moment.");
      return;
    }

    if (isSessionExpiredOffline) {
      showNotice(
        "Session Expired",
        "Your session has expired while offline. Connect to the internet and sign in again to save expenses."
      );
      return;
    }
    if (isEditMode && isLocalPendingId(expenseId)) {
      showNotice(
        "Pending Expense",
        "Pending offline expenses cannot be edited until they are synchronized."
      );
      return;
    }
    if (isEditMode && isReadOnlyOffline) {
      showNotice(
        "Read-Only Offline Mode",
        "Editing existing expenses requires an internet connection."
      );
      return;
    }
    if (!isEditMode && isOffline && !canCreateOfflineExpense) {
      showNotice(
        "Offline Creation Unavailable",
        "You cannot create expenses offline in your current session state. Connect to the internet and try again."
      );
      return;
    }
    if (isEditingBlocked) {
      showNotice(
        "Action Blocked",
        "This expense cannot be edited because settlements have already been recorded and confirmed in this group."
      );
      return;
    }

    if (!title.trim()) {
      showNotice("Validation Error", "Please enter an expense title.");
      return;
    }

    const numericAmount = parseFloat(amount);
    if (isNaN(numericAmount) || numericAmount <= 0) {
      showNotice("Validation Error", "Please enter a valid amount greater than 0.");
      return;
    }

    if (!selectedGroup) {
      showNotice("Validation Error", "Please select a group.");
      return;
    }

    if (!user) {
      showNotice("Error", "You must be logged in to save an expense.");
      return;
    }

    if (isOfflineCreateMode && groupMembers.length === 0) {
      showNotice(
        "Group Members Not Cached",
        "This group's member list is not saved offline yet. Open this group while online first before adding offline expenses."
      );
      return;
    }

    const participants = Array.from(
      new Set(
        splitEqually
          ? groupMembers.map((m) => m.user_id)
          : selectedParticipants
      )
    );

    if (participants.length === 0) {
      showNotice("Validation Error", "Please select at least one participant to split the bill.");
      return;
    }

    savingRef.current = true;
    setSaving(true);
    try {
      let res: AddExpenseResult;
      let savedOffline = false;

      if (isEditMode && expenseId) {
        const editRes = await updateExpenseWithSplits(
          expenseId,
          title,
          numericAmount,
          selectedGroup.id,
          participants,
          notes
        );
        res = { data: null, error: editRes.error };
      } else if (isOfflineCreateMode) {
        const localRes = await createLocalPendingExpenseWithSplits(
          user.id,
          title,
          numericAmount,
          user.id,
          selectedGroup.id,
          participants,
          notes
        );
        res = { data: null, error: localRes.error };
        savedOffline = !localRes.error;
      } else {
        res = await addExpenseWithSplits(
          title,
          numericAmount,
          user.id,
          selectedGroup.id,
          participants,
          notes
        );
        if (res.isNetworkError) {
          markOffline(true);
        }
      }

      if (res.error) {
        if (!isEditMode && !savedOffline && (res.isAmbiguous || res.isNetworkError)) {
          showNotice(
            "Could Not Confirm Save",
            "We could not confirm whether this expense was saved online due to a connection issue. Please check the group before retrying so a duplicate expense is not created."
          );
        } else {
          showNotice("Failed to save expense", res.error);
        }
      } else {
        showNotice(
          savedOffline ? "Saved Offline" : "Success",
          isEditMode
            ? "Expense updated successfully!"
            : savedOffline
              ? "Saved locally (Pending sync)"
              : "Expense saved successfully!"
        );
        router.back();
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const isGroupLocked = !!groupId || isEditMode;
  const isFormBlocked =
    isEditingBlocked ||
    isSessionExpiredOffline ||
    (isEditMode && (isReadOnlyOffline || isPendingExpense)) ||
    (!isEditMode && isOffline && !canCreateOfflineExpense);

  const bannerMessage = isSessionExpiredOffline
    ? "Session expired offline – connect to the internet and sign in again to add or edit expenses."
    : isEditMode && isPendingExpense
      ? "Pending offline expense – editing is disabled until it is synchronized."
      : isEditMode && isReadOnlyOffline
        ? "Offline – editing existing expenses requires an internet connection."
        : isOfflineCreateMode
          ? "Offline mode – new expenses are saved locally as Pending sync."
          : isReadOnlyOffline
            ? "Offline – creating or editing expenses requires an internet connection."
            : null;

  if (loadingExpense) {
    return (
      <SafeAreaView style={styles.safeArea} edges={["top", "left", "right"]}>
        <View style={styles.loadingContainer}>
          <ActivityIndicator color={theme.primary} size="large" />
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea} edges={["top", "left", "right"]}>
      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <Header 
          subtitle={isEditMode ? "Modify an existing shared bill" : "Create a new shared bill"} 
          title={isEditMode ? "Edit Expense" : "Add Expense"} 
        />

        {bannerMessage ? (
          <OfflineBanner
            message={bannerMessage}
            onRetry={() => {
              void retryAuth();
            }}
          />
        ) : null}

        <View style={styles.formCard}>
          {isEditingBlocked ? (
            <View style={styles.warningBanner}>
              <Text style={styles.warningText}>
                {isPendingExpense
                  ? "Pending offline expenses cannot be edited until they are synchronized."
                  : "⚠️ This expense cannot be edited because settlements have already been recorded and confirmed in this group."}
              </Text>
            </View>
          ) : null}

          <Text style={styles.label}>Expense Title</Text>
          <TextInput
            editable={!isFormBlocked}
            onChangeText={setTitle}
            placeholder="Dinner, rent, movie tickets..."
            placeholderTextColor={theme.textMuted}
            style={[styles.input, isFormBlocked && styles.inputDisabled]}
            value={title}
          />

          <Text style={styles.label}>Amount</Text>
          <TextInput
            editable={!isFormBlocked}
            keyboardType="decimal-pad"
            onChangeText={setAmount}
            placeholder="₹0.00"
            placeholderTextColor={theme.textMuted}
            style={[styles.input, isFormBlocked && styles.inputDisabled]}
            value={amount}
          />

          <Text style={styles.label}>Group</Text>
          <Pressable
            disabled={isGroupLocked || loadingGroups || isFormBlocked}
            onPress={() => setShowGroupModal(true)}
            style={[styles.selector, isGroupLocked && styles.selectorDisabled]}
          >
            {loadingGroups ? (
              <ActivityIndicator color={theme.primary} size="small" />
            ) : (
              <Text style={[styles.selectorText, !selectedGroup && styles.placeholderText]}>
                {selectedGroup ? selectedGroup.name : "Select a group"}
              </Text>
            )}
            {!isGroupLocked ? <Text style={styles.selectorArrow}>v</Text> : null}
          </Pressable>

          <Text style={styles.label}>Notes</Text>
          <TextInput
            editable={!isFormBlocked}
            multiline
            onChangeText={setNotes}
            placeholder="Add optional notes"
            placeholderTextColor={theme.textMuted}
            style={[styles.input, styles.notes, isFormBlocked && styles.inputDisabled]}
            textAlignVertical="top"
            value={notes}
          />

          <Text style={styles.label}>Split Type</Text>
          <View style={styles.splitTypeContainer}>
            <Pressable
              disabled={isFormBlocked}
              onPress={() => setSplitEqually(true)}
              style={[
                styles.splitTypeOption, 
                splitEqually && styles.splitTypeOptionSelected,
                isFormBlocked && styles.disabledOption
              ]}
            >
              <Text style={[styles.splitTypeOptionText, splitEqually && styles.splitTypeOptionTextSelected]}>
                Split Among All
              </Text>
            </Pressable>
            <Pressable
              disabled={isFormBlocked}
              onPress={() => setSplitEqually(false)}
              style={[
                styles.splitTypeOption, 
                !splitEqually && styles.splitTypeOptionSelected,
                isFormBlocked && styles.disabledOption
              ]}
            >
              <Text style={[styles.splitTypeOptionText, !splitEqually && styles.splitTypeOptionTextSelected]}>
                Selected Members
              </Text>
            </Pressable>
          </View>

          {selectedGroup && loadingMembers && splitEqually ? (
            <View style={styles.membersLoadingRow}>
              <ActivityIndicator color={theme.primary} size="small" />
              <Text style={styles.membersLoadingText}>Loading group members...</Text>
            </View>
          ) : null}

          {!splitEqually && selectedGroup ? (
            <View style={styles.checklistContainer}>
              <Text style={styles.checklistTitle}>Select Participants</Text>
              {loadingMembers ? (
                <ActivityIndicator color={theme.primary} size="small" style={{ marginVertical: 12 }} />
              ) : groupMembers.length === 0 ? (
                <Text style={styles.noMembersText}>No group members found.</Text>
              ) : (
                groupMembers.map((member) => {
                  const isChecked = selectedParticipants.includes(member.user_id);
                  const name = member.profiles?.full_name || "Unknown User";

                  return (
                    <Pressable
                      disabled={isFormBlocked}
                      key={member.user_id}
                      onPress={() => {
                        if (isChecked) {
                          if (selectedParticipants.length > 1) {
                            setSelectedParticipants(selectedParticipants.filter((id) => id !== member.user_id));
                          } else {
                            Alert.alert("Warning", "At least one participant must be checked.");
                          }
                        } else {
                          setSelectedParticipants([...selectedParticipants, member.user_id]);
                        }
                      }}
                      style={styles.checkRow}
                    >
                      <View style={[
                        styles.checkbox, 
                        isChecked && styles.checkboxChecked,
                        isFormBlocked && styles.disabledCheckbox
                      ]}>
                        {isChecked ? <Text style={styles.checkboxTick}>✓</Text> : null}
                      </View>
                      <Text style={styles.checkText}>{name}</Text>
                    </Pressable>
                  );
                })
              )}
            </View>
          ) : null}

          <CustomButton
            disabled={saving || isFormBlocked || loadingGroups || loadingMembers}
            onPress={handleSave}
            style={styles.saveButton}
            title={
              saving
                ? "Saving..."
                : loadingGroups || loadingMembers
                  ? "Loading Members..."
                  : isEditMode
                    ? "Save Changes"
                    : isOfflineCreateMode
                      ? "Save Offline Expense"
                      : "Save Expense"
            }
          />
        </View>
      </ScrollView>

      <Modal
        animationType="slide"
        transparent
        visible={showGroupModal}
        onRequestClose={() => setShowGroupModal(false)}
      >
        <Pressable
          style={styles.modalOverlay}
          onPress={() => setShowGroupModal(false)}
        >
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>Select Group</Text>
            {groups.length === 0 ? (
              <Text style={styles.noGroupsText}>No groups found. Create one first!</Text>
            ) : (
              <ScrollView style={styles.modalList}>
                {groups.map((item) => (
                  <Pressable
                    key={item.id}
                    onPress={() => {
                      if (item.id !== selectedGroup?.id) {
                        const seeded = buildSeededMembers(item);
                        if (!allowRemote && seeded.length > 0) {
                          setGroupMembers(seeded);
                          setSelectedParticipants(seeded.map((m) => m.user_id));
                          setLoadingMembers(false);
                        } else {
                          setGroupMembers([]);
                          setSelectedParticipants([]);
                          setLoadingMembers(true);
                        }
                        selectedGroupRef.current = item;
                        setSelectedGroup(item);
                      }
                      setShowGroupModal(false);
                    }}
                    style={styles.groupItem}
                  >
                    <Text style={styles.groupItemText}>{item.name}</Text>
                  </Pressable>
                ))}
              </ScrollView>
            )}
          </View>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

const getStyles = (theme: ColorTheme) => StyleSheet.create({
  safeArea: {
    backgroundColor: theme.background,
    flex: 1
  },
  scrollView: {
    backgroundColor: theme.background
  },
  content: {
    padding: 20,
    paddingBottom: 110
  },
  loadingContainer: {
    alignItems: "center",
    backgroundColor: theme.background,
    flex: 1,
    justifyContent: "center"
  },
  formCard: {
    backgroundColor: theme.card,
    borderRadius: 22,
    padding: 18,
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.06,
    shadowRadius: 20,
    elevation: 4
  },
  label: {
    color: theme.text,
    fontSize: 14,
    fontWeight: "800",
    marginBottom: 8,
    marginTop: 14
  },
  input: {
    backgroundColor: theme.input,
    borderColor: theme.border,
    borderRadius: 14,
    borderWidth: 1,
    color: theme.text,
    fontSize: 16,
    minHeight: 52,
    paddingHorizontal: 14
  },
  inputDisabled: {
    opacity: 0.6,
    backgroundColor: theme.border
  },
  notes: {
    minHeight: 104,
    paddingTop: 14
  },
  selector: {
    alignItems: "center",
    backgroundColor: theme.input,
    borderColor: theme.border,
    borderRadius: 14,
    borderWidth: 1,
    flexDirection: "row",
    justifyContent: "space-between",
    minHeight: 52,
    paddingHorizontal: 14
  },
  selectorDisabled: {
    opacity: 0.65,
    backgroundColor: theme.border
  },
  selectorText: {
    color: theme.text,
    fontSize: 16,
    fontWeight: "600"
  },
  placeholderText: {
    color: theme.textMuted
  },
  selectorArrow: {
    color: theme.textMuted,
    fontSize: 22
  },
  splitTypeContainer: {
    flexDirection: "row",
    gap: 10,
    marginTop: 4,
    marginBottom: 10
  },
  splitTypeOption: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.input,
    borderColor: theme.border,
    borderWidth: 1,
    borderRadius: 14,
    minHeight: 48
  },
  splitTypeOptionSelected: {
    backgroundColor: theme.primarySoft,
    borderColor: theme.primary
  },
  splitTypeOptionText: {
    color: theme.textMuted,
    fontSize: 14,
    fontWeight: "700"
  },
  splitTypeOptionTextSelected: {
    color: theme.primaryDark
  },
  disabledOption: {
    opacity: 0.5
  },
  checklistContainer: {
    backgroundColor: theme.input,
    borderColor: theme.border,
    borderWidth: 1,
    borderRadius: 16,
    padding: 14,
    marginTop: 12,
    marginBottom: 6
  },
  checklistTitle: {
    color: theme.text,
    fontSize: 15,
    fontWeight: "800",
    marginBottom: 12
  },
  checkRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 10,
    borderBottomColor: theme.border,
    borderBottomWidth: 1
  },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: theme.textMuted,
    alignItems: "center",
    justifyContent: "center",
    marginRight: 12
  },
  checkboxChecked: {
    backgroundColor: theme.primary,
    borderColor: theme.primary
  },
  checkboxTick: {
    color: theme.white,
    fontSize: 13,
    fontWeight: "900"
  },
  disabledCheckbox: {
    opacity: 0.5
  },
  checkText: {
    color: theme.text,
    fontSize: 15,
    fontWeight: "600"
  },
  noMembersText: {
    color: theme.textMuted,
    fontSize: 13,
    textAlign: "center",
    marginVertical: 10
  },
  membersLoadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 6,
    marginBottom: 4
  },
  membersLoadingText: {
    color: theme.textMuted,
    fontSize: 13,
    fontWeight: "600"
  },
  saveButton: {
    marginTop: 22
  },
  warningBanner: {
    backgroundColor: theme.dangerSoft,
    borderRadius: 14,
    padding: 14,
    marginBottom: 18,
    borderWidth: 1,
    borderColor: theme.danger + "33"
  },
  warningText: {
    color: theme.danger,
    fontSize: 13,
    fontWeight: "700",
    textAlign: "center",
    lineHeight: 18
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.4)",
    justifyContent: "flex-end"
  },
  modalContent: {
    backgroundColor: theme.background,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    maxHeight: "75%",
    padding: 24,
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: -10 },
    shadowOpacity: 0.1,
    shadowRadius: 16,
    elevation: 10
  },
  modalTitle: {
    color: theme.text,
    fontSize: 20,
    fontWeight: "900",
    marginBottom: 20,
    textAlign: "center"
  },
  modalList: {
    marginBottom: 20
  },
  groupItem: {
    borderBottomColor: theme.border,
    borderBottomWidth: 1,
    paddingVertical: 16,
    paddingHorizontal: 8
  },
  groupItemText: {
    color: theme.text,
    fontSize: 16,
    fontWeight: "600"
  },
  noGroupsText: {
    color: theme.textMuted,
    fontSize: 15,
    textAlign: "center",
    paddingVertical: 20
  }
});
