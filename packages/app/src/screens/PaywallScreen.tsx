import { useEffect, useRef, useState } from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  isValidEmail, LICENSE_HINT, openSafeUrl, startCheckout,
  type BillingActions, type BillingStatus, type PaidPlan, type Plan,
} from '../lib/billing';

interface Props {
  status?: BillingStatus | null;
  billing?: BillingActions;
  onDismiss?: () => void;
  openUrl?: (url: string) => Promise<unknown>;
}

// Bound on purpose: Linking.openURL uses `this`, so passing it bare threw on
// the phone and every link reported 'Could not open' (found in review).
const openWithLinking = (url: string): Promise<unknown> => Linking.openURL(url);

export function PaywallScreen({ status, billing, onDismiss, openUrl = openWithLinking }: Props) {
  const [loadedStatus, setLoadedStatus] = useState<BillingStatus | null>(null);
  const [loading, setLoading] = useState(!status && !!billing);
  const [email, setEmail] = useState('');
  const [plan, setPlan] = useState<PaidPlan>('pro');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const generation = useRef(0);
  const current = status ?? loadedStatus;

  useEffect(() => {
    setLoadedStatus(null);
    setMessage(null);
    setEmail('');
    setBusy(false);
    inFlight.current = false;
    const request = generation.current;
    setLoading(!status && !!billing);
    if (!status && billing) {
      async function load(actions: BillingActions) {
        try {
          const next = await actions.billing();
          if (generation.current === request) setLoadedStatus(next);
        } catch {
          // The tiers and licence instructions are useful even offline.
        } finally {
          if (generation.current === request) setLoading(false);
        }
      }
      void load(billing);
    }
    // Discard pending results when dismissed, unmounted or the server changes.
    return () => { generation.current++; };
  }, [status, billing]);

  async function seePrices() {
    if (!current) return;
    const request = generation.current;
    setMessage(null);
    const opened = await openSafeUrl(current.upgradeUrl, openUrl);
    if (!opened && generation.current === request) setMessage('Could not open the pricing page.');
  }

  async function upgrade() {
    if (!current || inFlight.current) return;
    setMessage(null);
    if (!isValidEmail(email)) {
      setMessage('Enter a valid email address.');
      return;
    }
    const request = generation.current;
    inFlight.current = true;
    setBusy(true);
    try {
      const result = await startCheckout({ checkoutUrl: current.checkoutUrl, plan, email });
      if (generation.current !== request) return;
      if (!result.ok) {
        setMessage(result.reason);
      } else {
        const opened = await openSafeUrl(result.url, openUrl);
        if (!opened && generation.current === request) setMessage('Could not open checkout.');
      }
    } finally {
      if (generation.current === request) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }

  const tiers: { id: Plan; features: string[] }[] = [
    { id: 'free', features: [(current?.limit ?? 100) + ' commands a month', '1 seat'] },
    { id: 'pro', features: ['Unlimited commands', 'Seats on your licence'] },
    { id: 'team', features: ['Unlimited commands', 'Up to 10 seats', 'Team invites'] },
    { id: 'enterprise', features: ['Unlimited commands', 'Unlimited seats', 'Team invites', 'Priority email support'] },
  ];

  return (
    <ScrollView style={styles.container} contentContainerStyle={[styles.content, onDismiss && styles.modalContent]} keyboardShouldPersistTaps="handled">
      <Text accessibilityRole="header" style={styles.title}>UPGRADE VIGYL</Text>
      <Text accessibilityRole={current?.message ? 'alert' : undefined} style={styles.subtitle}>{current?.message ?? 'Plans'}</Text>
      {current && (
        <Text style={styles.usage}>
          {current.plan === 'enterprise' && 'Enterprise · Unlimited seats · '}
          {current.limit === null ? 'Unlimited commands' : current.used + ' / ' + current.limit + ' commands this month'}
        </Text>
      )}

      <View style={styles.plans}>
        {tiers.map(tier => {
          const paid = tier.id !== 'free';
          const selected = tier.id === plan;
          const card = (
            <>
              <View style={styles.planHeader}>
                <Text style={styles.planName}>{tier.id.toUpperCase()}</Text>
                {current?.plan === tier.id && <Text style={styles.current}>CURRENT</Text>}
              </View>
              {tier.features.map(feature => <Text key={feature} style={styles.feature}>{feature}</Text>)}
            </>
          );
          return paid ? (
            <Pressable key={tier.id} accessibilityRole="radio" accessibilityLabel={tier.id.toUpperCase() + (current?.plan === tier.id ? ', current plan' : '') + ', ' + tier.features.join(', ')}
              accessibilityState={{ checked: selected, disabled: busy }}
              disabled={busy} onPress={() => { if (tier.id !== 'free') setPlan(tier.id); }}
              style={[styles.planCard, selected && styles.selected]}>
              {card}
            </Pressable>
          ) : <View key={tier.id} style={styles.planCard}>{card}</View>;
        })}
      </View>

      {loading ? <Text style={styles.subtitle}>LOADING...</Text> : current ? (
        <View style={styles.emailSection}>
          <Pressable accessibilityRole="button" onPress={() => { void seePrices(); }} style={styles.secondary}>
            <Text style={styles.secondaryText}>SEE PRICES</Text>
          </Pressable>
          <Text style={styles.label}>EMAIL</Text>
          <TextInput
            accessibilityLabel="EMAIL" style={styles.emailInput} value={email} onChangeText={setEmail}
            placeholder="your@email.com" placeholderTextColor="#888"
            keyboardType="email-address" autoCapitalize="none" autoCorrect={false}
            autoComplete="email" textContentType="emailAddress" editable={!busy}
          />
          <Pressable accessibilityRole="button" accessibilityLabel="UPGRADE" disabled={busy}
            onPress={() => { void upgrade(); }} style={[styles.primary, busy && styles.disabled]}>
            <Text style={styles.primaryText}>{busy ? 'OPENING CHECKOUT...' : 'UPGRADE'}</Text>
          </Pressable>
        </View>
      ) : <Text accessibilityRole="alert" style={styles.subtitle}>Connect to a server to upgrade.</Text>}
      {message && <Text accessibilityRole="alert" style={styles.subtitle}>{message}</Text>}
      <Text selectable style={styles.hint}>{LICENSE_HINT}</Text>
      {onDismiss && (
        <Pressable accessibilityRole="button" onPress={onDismiss} style={styles.dismiss}>
          <Text style={styles.secondaryText}>{!current || current.plan === 'free' ? 'CONTINUE ON FREE' : 'CLOSE'}</Text>
        </Pressable>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  content: { padding: 20, gap: 12 },
  modalContent: { paddingTop: 60, paddingBottom: 40 },
  title: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 18, letterSpacing: 4 },
  subtitle: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 12, lineHeight: 18 },
  usage: { color: '#fff', fontFamily: 'SpaceMono-Bold', fontSize: 12 },
  plans: { gap: 10 },
  planCard: { backgroundColor: '#0a0a0a', borderRadius: 12, padding: 16, borderWidth: 1, borderColor: '#333', gap: 4 },
  selected: { borderColor: '#fff' },
  planHeader: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 6 },
  planName: { color: '#fff', fontFamily: 'SpaceMono-Bold', fontSize: 13, letterSpacing: 2 },
  current: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 11 },
  feature: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 11 },
  emailSection: { gap: 10 },
  label: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 11, letterSpacing: 2 },
  emailInput: { backgroundColor: '#0a0a0a', borderRadius: 10, borderWidth: 1, borderColor: '#333', color: '#fff', fontFamily: 'SpaceMono', fontSize: 13, padding: 14 },
  primary: { backgroundColor: '#fff', borderRadius: 12, paddingVertical: 16, alignItems: 'center' },
  primaryText: { color: '#000', fontFamily: 'SpaceMono-Bold', fontSize: 13 },
  disabled: { opacity: 0.5 },
  secondary: { borderWidth: 1, borderColor: '#333', borderRadius: 8, minHeight: 44, justifyContent: 'center', alignItems: 'center' },
  secondaryText: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 11 },
  hint: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 11, lineHeight: 18 },
  dismiss: { minHeight: 44, justifyContent: 'center', alignItems: 'center' },
});
