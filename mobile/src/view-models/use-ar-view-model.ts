import { useI18n } from "@/i18n";
import { ApiError } from "@/services/api";
import {
  arService,
  type ArEvidence,
  type ArIntervention,
  type ArLocalPhoto,
} from "@/services/ar-service";
import { spaceService } from "@/services/space-service";
import {
  buildArOverlayMarkers,
  buildArPhotoAnnotations,
  parseArMarkerPayload,
  type ArFiche,
  type ArOverlayMarker,
} from "@/utils/ar-helpers";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type ArMode = "setup" | "scan" | "recognize" | "assist" | "history" | "historyDetail";

export interface ArSpaceOption {
  id: string;
  name: string;
}

/**
 * State machine of the AR assistance screen (spec §8.1):
 * setup (space + fiche or scan/recognise) → assist (camera overlay, steps, proof, confirm, photo) → history.
 */
export function useArViewModel() {
  const { translations } = useI18n();
  const t = translations.ar;
  const [mode, setMode] = useState<ArMode>("setup");
  const [spaces, setSpaces] = useState<ArSpaceOption[]>([]);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const [fiches, setFiches] = useState<ArFiche[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [fiche, setFiche] = useState<ArFiche | null>(null);
  const [activeStepIndex, setActiveStepIndex] = useState(0);
  const [confirmedStepIds, setConfirmedStepIds] = useState<string[]>([]);
  const [intervention, setIntervention] = useState<ArIntervention | null>(null);
  const [evidence, setEvidence] = useState<ArEvidence | null>(null);
  const [evidenceLoading, setEvidenceLoading] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [recognizing, setRecognizing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState("");

  const [history, setHistory] = useState<ArIntervention[]>([]);
  const [historyDetail, setHistoryDetail] = useState<ArIntervention | null>(null);

  const qrLock = useRef(false);

  const errorText = useCallback(
    (err: unknown): string => {
      if (err instanceof ApiError && err.message) return err.message;
      return t.genericError;
    },
    [t.genericError],
  );

  const loadFiches = useCallback(async (spaceId: string | null) => {
    setLoading(true);
    try {
      const list = await arService.listFiches(spaceId ?? undefined);
      setFiches(Array.isArray(list) ? list : []);
    } catch (err) {
      setFiches([]);
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [errorText]);

  useEffect(() => {
    let active = true;
    (async () => {
      setLoading(true);
      try {
        const res = await spaceService.listSpaces({ limit: 100 });
        if (!active) return;
        const list = (res.data ?? []).map((space: { id: string; name: string }) => ({
          id: space.id,
          name: space.name,
        }));
        setSpaces(list);
        const fichesList = await arService.listFiches(undefined);
        if (active) setFiches(Array.isArray(fichesList) ? fichesList : []);
      } catch (err) {
        if (active) {
          setFiches([]);
          setError(err instanceof ApiError && err.message ? err.message : t.genericError);
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial load only
  }, []);

  const markers: ArOverlayMarker[] = useMemo(
    () => (fiche ? buildArOverlayMarkers(fiche.steps) : []),
    [fiche],
  );
  const activeStep = fiche?.steps[activeStepIndex] ?? null;
  const activeConfirmed = activeStep ? confirmedStepIds.includes(activeStep.id) : false;

  const beginAssist = useCallback(
    async (full: ArFiche) => {
      setFiche(full);
      setActiveStepIndex(0);
      setConfirmedStepIds([]);
      setEvidence(null);
      setNote("");
      setNotice(null);
      setError(null);
      setMode("assist");
      try {
        const created = await arService.createIntervention(full.id);
        setIntervention(created);
        setConfirmedStepIds(created.confirmedSteps.map((step) => step.stepId));
      } catch (err) {
        setIntervention(null);
        setError(errorText(err));
      }
    },
    [errorText],
  );

  const openFiche = useCallback(
    async (id: string) => {
      if (loading) return;
      setLoading(true);
      setError(null);
      try {
        const full = await arService.getFiche(id);
        await beginAssist(full);
      } catch (err) {
        setError(errorText(err));
      } finally {
        setLoading(false);
      }
    },
    [beginAssist, errorText, loading],
  );

  const chooseSpace = useCallback(
    (spaceId: string | null) => {
      setSelectedSpaceId(spaceId);
      setError(null);
      void loadFiches(spaceId);
    },
    [loadFiches],
  );

  const startScan = useCallback(() => {
    qrLock.current = false;
    setError(null);
    setNotice(null);
    setMode("scan");
  }, []);

  const startRecognize = useCallback(() => {
    setError(null);
    setNotice(null);
    setMode("recognize");
  }, []);

  const handleQrScan = useCallback(
    async (raw: string) => {
      if (qrLock.current) return;
      const code = parseArMarkerPayload(raw);
      if (!code) {
        setError(t.invalidMarker);
        return;
      }
      qrLock.current = true;
      setError(null);
      setLoading(true);
      try {
        const full = await arService.getFicheByMarker(code);
        await beginAssist(full);
      } catch (err) {
        qrLock.current = false;
        setError(errorText(err));
      } finally {
        setLoading(false);
      }
    },
    [beginAssist, errorText, t.invalidMarker],
  );

  const handleRecognizedPhoto = useCallback(
    async (photo: ArLocalPhoto) => {
      if (recognizing) return;
      setRecognizing(true);
      setError(null);
      setNotice(null);
      try {
        const result = await arService.recognize(photo, selectedSpaceId ?? undefined);
        if (result.matched && result.ficheId) {
          const full = await arService.getFiche(result.ficheId);
          await beginAssist(full);
        } else if (result.reason === "not_configured") {
          setError(t.recognitionNotConfigured);
        } else {
          setError(t.recognitionNoMatch);
        }
      } catch (err) {
        setError(errorText(err));
      } finally {
        setRecognizing(false);
      }
    },
    [beginAssist, errorText, recognizing, selectedSpaceId, t.recognitionNoMatch, t.recognitionNotConfigured],
  );

  const backToSetup = useCallback(() => {
    setError(null);
    setNotice(null);
    setEvidence(null);
    setMode("setup");
    setSelectedSpaceId(null);
    void loadFiches(null);
  }, [loadFiches]);

  const selectStep = useCallback((index: number) => {
    setActiveStepIndex(index);
    setEvidence(null);
    setError(null);
  }, []);

  const nextStep = useCallback(() => {
    setActiveStepIndex((index) => {
      if (!fiche) return index;
      const max = fiche.steps.length - 1;
      if (index >= max) return index;
      setEvidence(null);
      return index + 1;
    });
  }, [fiche]);

  const previousStep = useCallback(() => {
    setActiveStepIndex((index) => {
      if (index <= 0) return index;
      setEvidence(null);
      return index - 1;
    });
  }, []);

  const confirmActiveStep = useCallback(async () => {
    if (!fiche || !activeStep || !intervention || saving) return;
    if (confirmedStepIds.includes(activeStep.id)) {
      setNotice(t.stepAlreadyConfirmed);
      return;
    }
    const previous = confirmedStepIds;
    const next = [...previous, activeStep.id];
    setConfirmedStepIds(next);
    setSaving(true);
    setError(null);
    try {
      const updated = await arService.updateIntervention(intervention.id, { confirmedStepIds: next });
      setIntervention(updated);
      setNotice(t.stepConfirmed);
      if (activeStepIndex < fiche.steps.length - 1) {
        setActiveStepIndex(activeStepIndex + 1);
        setEvidence(null);
      }
    } catch (err) {
      setConfirmedStepIds(previous);
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }, [
    activeStep,
    activeStepIndex,
    confirmedStepIds,
    errorText,
    fiche,
    intervention,
    saving,
    t.stepAlreadyConfirmed,
    t.stepConfirmed,
  ]);

  const loadEvidence = useCallback(async () => {
    if (!fiche || !activeStep || evidenceLoading) return;
    setEvidenceLoading(true);
    setError(null);
    try {
      const result = await arService.stepEvidence(fiche.id, activeStep.id);
      setEvidence(result);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setEvidenceLoading(false);
    }
  }, [activeStep, errorText, evidenceLoading, fiche]);

  const takeAnnotatedPhoto = useCallback(
    async (photo: ArLocalPhoto) => {
      if (!fiche || !intervention || photoBusy) return;
      setPhotoBusy(true);
      setError(null);
      setNotice(null);
      try {
        const annotations = buildArPhotoAnnotations(fiche.steps);
        const updated = await arService.uploadPhoto(intervention.id, photo, annotations);
        setIntervention(updated);
        setNotice(t.photoSaved);
      } catch (err) {
        setError(errorText(err));
      } finally {
        setPhotoBusy(false);
      }
    },
    [errorText, fiche, intervention, photoBusy, t.photoSaved],
  );

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await arService.listMyInterventions(1);
      setHistory(Array.isArray(res.data) ? res.data : []);
    } catch (err) {
      setHistory([]);
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [errorText]);

  const openHistory = useCallback(() => {
    setError(null);
    setNotice(null);
    setMode("history");
    void loadHistory();
  }, [loadHistory]);

  const finishIntervention = useCallback(async () => {
    if (saving) return;
    if (!intervention) {
      openHistory();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await arService.updateIntervention(intervention.id, {
        status: "completed",
        confirmedStepIds,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setIntervention(updated);
      setFiche(null);
      setEvidence(null);
      setMode("history");
      await loadHistory();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }, [confirmedStepIds, errorText, intervention, loadHistory, note, openHistory, saving]);

  const openHistoryItem = useCallback((item: ArIntervention) => {
    setHistoryDetail(item);
    setMode("historyDetail");
  }, []);

  const closeHistoryDetail = useCallback(() => {
    setHistoryDetail(null);
    setMode("history");
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return {
    t,
    mode,
    spaces,
    selectedSpaceId,
    fiches,
    loading,
    error,
    notice,
    fiche,
    markers,
    activeStep,
    activeStepIndex,
    activeConfirmed,
    confirmedStepIds,
    intervention,
    evidence,
    evidenceLoading,
    photoBusy,
    recognizing,
    saving,
    note,
    setNote,
    history,
    historyDetail,
    chooseSpace,
    openFiche,
    startScan,
    startRecognize,
    handleQrScan,
    handleRecognizedPhoto,
    backToSetup,
    selectStep,
    nextStep,
    previousStep,
    confirmActiveStep,
    loadEvidence,
    takeAnnotatedPhoto,
    finishIntervention,
    openHistory,
    openHistoryItem,
    closeHistoryDetail,
    clearError,
  };
}
