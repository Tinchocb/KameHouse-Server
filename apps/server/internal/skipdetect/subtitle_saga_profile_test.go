package skipdetect

import "testing"

func TestSagaProfile_MultiSagaIsolationAndLearnedTriggers(t *testing.T) {
	episodes := []episodeFile{
		// Saga 1: Saiyajin (OP1 con estilo ASS custom "CancionIntro" y frase de preview propia repetida)
		{EpisodeNumber: 1, SagaKey: "saiyajin", Duration: 1440},
		{EpisodeNumber: 2, SagaKey: "saiyajin", Duration: 1440, Title: "El guerrero misterioso"},
		// Saga 2: Majin Buu (OP2 distinto en SRT plano + frase recap repetida propia + preview distinto)
		{EpisodeNumber: 200, SagaKey: "majin-buu", Duration: 1440},
		{EpisodeNumber: 201, SagaKey: "majin-buu", Duration: 1440, Title: "El despertar del monstruo"},
	}

	eventsByEp := map[int][]SubEvent{
		1: {
			{Start: 0, End: 45, Style: "CancionIntro", Format: "ass", CleanText: "Cha la head cha la"},
			{Start: 46, End: 90, Style: "CancionIntro", Format: "ass", CleanText: "Sin importar lo que pase"},
			{Start: 500, End: 505, Style: "Default", Format: "ass", CleanText: "Pelea en la montaña"},
			{Start: 1300, End: 1390, Style: "CancionCierre", Format: "ass", CleanText: "Sal de ahí dragón mágico"},
			{Start: 1395, End: 1410, Style: "Default", Format: "ass", CleanText: "La leyenda continúa mañana por la tarde"},
			{Start: 1410, End: 1425, Style: "Default", Format: "ass", CleanText: "Prepárate para el combate"},
		},
		2: {
			{Start: 0, End: 45, Style: "CancionIntro", Format: "ass", CleanText: "Cha la head cha la"},
			{Start: 46, End: 90, Style: "CancionIntro", Format: "ass", CleanText: "Sin importar lo que pase"},
			{Start: 500, End: 505, Style: "Default", Format: "ass", CleanText: "Otro diálogo del cuerpo"},
			{Start: 1300, End: 1390, Style: "CancionCierre", Format: "ass", CleanText: "Sal de ahí dragón mágico"},
			{Start: 1395, End: 1410, Style: "Default", Format: "ass", CleanText: "La leyenda continúa mañana por la tarde"},
			{Start: 1410, End: 1428, Style: "Default", Format: "ass", CleanText: "Se revela la verdad"},
		},
		200: {
			{Start: 20, End: 65, Format: "srt", CleanText: "El poder oculto despierta en tu interior"},
			{Start: 66, End: 110, Format: "srt", CleanText: "Vuela libre hacia el cielo infinito"},
			{Start: 500, End: 505, Format: "srt", CleanText: "Entrenando en el templo"},
			{Start: 1310, End: 1400, Format: "srt", CleanText: "Somos ángeles que brillan en la oscuridad"},
			{Start: 1402, End: 1420, Format: "srt", CleanText: "¡Hola, soy Goku!"},
			{Start: 1421, End: 1432, Format: "srt", CleanText: "¡Definitivamente, no se lo pierdan!"},
		},
		201: {
			{Start: 20, End: 65, Format: "srt", CleanText: "El poder oculto despierta en tu interior"},
			{Start: 66, End: 110, Format: "srt", CleanText: "Vuela libre hacia el cielo infinito"},
			{Start: 112, End: 120, Format: "srt", CleanText: "En el capítulo anterior de Dragon Ball Z, Gohan fue al torneo."},
			{Start: 145, End: 150, Format: "srt", CleanText: "Hoy presentamos: El despertar del monstruo"},
			{Start: 500, End: 505, Format: "srt", CleanText: "Diálogo del torneo"},
			{Start: 1310, End: 1400, Format: "srt", CleanText: "Somos ángeles que brillan en la oscuridad"},
			{Start: 1402, End: 1420, Format: "srt", CleanText: "¡Hola, soy Goku!"},
			{Start: 1421, End: 1432, Format: "srt", CleanText: "¡Definitivamente, no se lo pierdan!"},
		},
	}

	sourcesByEp := map[int]SubSourceInfo{
		1:   {Origin: "cache", Format: "ass"},
		2:   {Origin: "cache", Format: "ass"},
		200: {Origin: "extsubs", Format: "srt"},
		201: {Origin: "extsubs", Format: "srt"},
	}

	diags := DiagnoseSeriesSubtitles(episodes, eventsByEp, sourcesByEp)

	if diags[1].SagaKey != "saiyajin" || diags[200].SagaKey != "majin-buu" {
		t.Fatalf("SagaKeys = (%q, %q), want (saiyajin, majin-buu)", diags[1].SagaKey, diags[200].SagaKey)
	}
	if diags[2].Op == nil || diags[2].Op.Start != 0 || diags[2].Op.End != 90 {
		t.Fatalf("ep 2 OP = %+v, want [0, 90]", diags[2].Op)
	}
	if diags[2].Preview == nil || diags[2].Preview.Start != 1395 || diags[2].Preview.End != 1428 {
		t.Fatalf("ep 2 Preview aprendido por saga = %+v, want [1395, 1428]", diags[2].Preview)
	}
	if diags[201].Op == nil || diags[201].Op.Start != 20 || diags[201].Op.End != 110 {
		t.Fatalf("ep 201 OP = %+v, want [20, 110]", diags[201].Op)
	}
	if diags[201].Recap == nil || diags[201].Recap.Start != 110 || diags[201].Recap.End != 145 {
		t.Fatalf("ep 201 Recap ('En el capítulo anterior' + 'Hoy presentamos:') = %+v, want [110, 145]", diags[201].Recap)
	}
	if diags[201].Preview == nil || diags[201].Preview.Start != 1402 || diags[201].Preview.End != 1432 {
		t.Fatalf("ep 201 Preview ('¡Hola, soy Goku!') = %+v, want [1402, 1432]", diags[201].Preview)
	}
}

func TestDiagnoseRecap_TitleMatchFromLibraryEpisodeAndToBeContinuedED(t *testing.T) {
	episodes := []episodeFile{
		{EpisodeNumber: 5, SagaKey: "freezer", Title: "La transformación de Freezer", Duration: 1440},
	}

	evs := []SubEvent{
		{Start: 0, End: 90, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Intro"},
		{Start: 95, End: 102, Format: "srt", CleanText: "Anteriormente en la batalla de Namekusei"},
		{Start: 138, End: 143, Format: "srt", CleanText: "La transformación de Freezer"},
		{Start: 500, End: 505, Format: "srt", CleanText: "Escena media"},
		{Start: 1345, End: 1349, Format: "srt", CleanText: "Continuará..."},
		// Hueco de 91s desde 1349 hasta 1440 (fin del episodio) -> ED
	}

	diags := DiagnoseSeriesSubtitles(episodes, map[int][]SubEvent{5: evs}, map[int]SubSourceInfo{
		5: {Origin: "extsubs", Format: "srt"},
	})
	d := diags[5]
	if d.Recap == nil || d.Recap.Start != 90 || d.Recap.End != 138 {
		t.Fatalf("Recap por LibraryEpisode.Title = %+v, want [90, 138]", d.Recap)
	}
	if d.Ed == nil || d.Ed.Start != 1349 || d.Ed.End != 1440 {
		t.Fatalf("ED tras 'Continuará...' = %+v, want [1349, 1440]", d.Ed)
	}
}

func TestIsGenericSubStyle_SpanishAndCustomSongStyles(t *testing.T) {
	shouldBeGeneric := []string{
		"Default", "Diálogos", "Dialogo", "dialogos", "Diálogos Principales",
		"Español", "espanol", "Español Latino", "Latino", "Narrador",
		"Subtítulos", "subtitulos", "Italics", "Cursiva", "Default_Italics",
	}
	for _, st := range shouldBeGeneric {
		if !isGenericSubStyle(st) {
			t.Errorf("isGenericSubStyle(%q) = false, want true", st)
		}
	}

	shouldBeSong := []string{
		"CancionIntro", "CancionCierre", "OP_Latino", "ED_Español",
		"Romaji_ED", "Lyrics_Latino", "Ending_2", "TemaApertura",
	}
	for _, st := range shouldBeSong {
		if isGenericSubStyle(st) {
			t.Errorf("isGenericSubStyle(%q) = true, want false", st)
		}
	}
}

func TestSagaProfile_DBZDialogosAndMajinBuuCharacterStyleNotLearned(t *testing.T) {
	// Caso 1: DBZ Androids/Cell — todos los diálogos y letras usan estilo "Diálogos".
	// Ep 135 tiene un cluster de diálogo mid-episode (1112..1234, 122s) más largo que el ED real (1365..1441, 76s).
	androidsEps := []episodeFile{
		{EpisodeNumber: 134, SagaKey: "androides", Duration: 1479},
		{EpisodeNumber: 135, SagaKey: "androides", Duration: 1479},
	}
	makeDialogosBody := func(prefix string) []SubEvent {
		var evs []SubEvent
		for i := 0; i < 15; i++ {
			st := 400.0 + float64(i)*25.0
			evs = append(evs, SubEvent{
				Start: st, End: st + 4, Style: "Diálogos", Format: "ass",
				CleanText: prefix + " diálogo de cuerpo número " + string(rune('A'+i)),
			})
		}
		return evs
	}

	ep134 := append([]SubEvent{
		{Start: 0, End: 45, Style: "Diálogos", Format: "ass", CleanText: "El cielo resplandece a mi alrededor"},
		{Start: 46, End: 90, Style: "Diálogos", Format: "ass", CleanText: "Al volar destellos brillan en las nubes"},
	}, makeDialogosBody("ep134")...)
	ep134 = append(ep134,
		SubEvent{Start: 1365, End: 1403, Style: "Diálogos", Format: "ass", CleanText: "Sal de ahí dragón mágico cumple mi deseo"},
		SubEvent{Start: 1404, End: 1441, Style: "Diálogos", Format: "ass", CleanText: "Lucha por amor y paz en el universo"},
		SubEvent{Start: 1450, End: 1476, Style: "Diálogos", Format: "ass", CleanText: "¡Hola, soy Goku! ¡No te lo pierdas!"},
	)

	ep135 := append([]SubEvent{
		{Start: 0, End: 45, Style: "Diálogos", Format: "ass", CleanText: "El cielo resplandece a mi alrededor"},
		{Start: 46, End: 90, Style: "Diálogos", Format: "ass", CleanText: "Al volar destellos brillan en las nubes"},
	}, makeDialogosBody("ep135")...)
	// Bloque de diálogo mid-episode de 122s (1112..1234) con estilo "Diálogos"
	for ts := 1112.0; ts <= 1230.0; ts += 15.0 {
		ep135 = append(ep135, SubEvent{
			Start: ts, End: ts + 4, Style: "Diálogos", Format: "ass",
			CleanText: "Vegeta combate contra el androide número dieciocho",
		})
	}
	ep135 = append(ep135,
		SubEvent{Start: 1365, End: 1403, Style: "Diálogos", Format: "ass", CleanText: "Sal de ahí dragón mágico cumple mi deseo"},
		SubEvent{Start: 1404, End: 1441, Style: "Diálogos", Format: "ass", CleanText: "Lucha por amor y paz en el universo"},
		SubEvent{Start: 1450, End: 1476, Style: "Diálogos", Format: "ass", CleanText: "¡Hola, soy Goku! ¡No te lo pierdas!"},
	)

	diags, ctxBySaga := diagnoseSeriesSubtitlesWithContext(
		androidsEps,
		map[int][]SubEvent{134: ep134, 135: ep135},
		map[int]SubSourceInfo{
			134: {Origin: "mkv-cued", Format: "ass"},
			135: {Origin: "mkv-cued", Format: "ass"},
		},
	)
	prof := ctxBySaga["androides"].Profile
	if prof.hasOpStyle("Diálogos") || prof.hasEdStyle("Diálogos") {
		t.Fatalf("Diálogos no debe aprenderse como OpStyle/EdStyle: %+v", prof)
	}
	d135 := diags[135]
	if d135.Ed == nil || d135.Ed.Start != 1365 || d135.Ed.End != 1450 {
		t.Fatalf("ep 135 ED = %+v, want [1365, 1450] (real ED bridged to preview, not 1112..1234 dialogue)", d135.Ed)
	}

	// Caso 2: DBZ Majin Buu — estilo de personaje "Gokuh" usado en cuerpo + preview "Próximamente en Dragon Ball Z".
	buuEps := []episodeFile{
		{EpisodeNumber: 244, SagaKey: "majin-buu", Duration: 1480},
		{EpisodeNumber: 245, SagaKey: "majin-buu", Duration: 1480},
	}
	makeBuuEp := func(uniqueBody string) []SubEvent {
		evs := []SubEvent{
			{Start: 0, End: 45, Style: "OP_Kara", Format: "ass", IsKaraoke: true, CleanText: "We gotta power verso uno"},
			{Start: 46, End: 90, Style: "OP_Kara", Format: "ass", IsKaraoke: true, CleanText: "We gotta power verso dos"},
		}
		// Diálogo en cuerpo usando estilos de personaje ("Gokuh", "Kaioh")
		for i := 0; i < 6; i++ {
			st := 380.0 + float64(i)*15.0
			evs = append(evs,
				SubEvent{Start: st, End: st + 3, Style: "Gokuh", Format: "ass", CleanText: uniqueBody + " goku " + string(rune('a'+i))},
				SubEvent{Start: st + 4, End: st + 7, Style: "Kaioh", Format: "ass", CleanText: uniqueBody + " kaioh " + string(rune('a'+i))},
			)
		}
		evs = append(evs,
			// ED2 real: 1353.8..1440.0
			SubEvent{Start: 1353.8, End: 1396.0, Style: "ED2_Song", Format: "ass", IsKaraoke: true, CleanText: "Boku tachi wa tenshi datta verso uno"},
			SubEvent{Start: 1397.0, End: 1440.0, Style: "ED2_Song", Format: "ass", IsKaraoke: true, CleanText: "Boku tachi wa tenshi datta verso dos"},
			// Preview en estilo de personaje "Gokuh" con frase repetida no-regex + "Próximamente en Dragon Ball Z"
			SubEvent{Start: 1453.6, End: 1460.0, Style: "Gokuh", Format: "ass", CleanText: "La batalla decisiva de la galaxia continúa"},
			SubEvent{Start: 1462.0, End: 1467.5, Style: "Gokuh", Format: "ass", CleanText: uniqueBody + " adelanto"},
			SubEvent{Start: 1468.3, End: 1477.3, Style: "Gokuh", Format: "ass", CleanText: "Próximamente en Dragon Ball Z"},
		)
		return evs
	}

	buuDiags, buuCtx := diagnoseSeriesSubtitlesWithContext(
		buuEps,
		map[int][]SubEvent{244: makeBuuEp("ep244"), 245: makeBuuEp("ep245")},
		map[int]SubSourceInfo{
			244: {Origin: "mkv-cued", Format: "ass"},
			245: {Origin: "mkv-cued", Format: "ass"},
		},
	)
	buuProf := buuCtx["majin-buu"].Profile
	if buuProf.hasEdStyle("Gokuh") || buuProf.hasOpStyle("Gokuh") {
		t.Fatalf("estilo de cuerpo 'Gokuh' no debe aprenderse como OpStyle/EdStyle: %+v", buuProf)
	}
	if buuCtx["majin-buu"].EdRepeated[244]["la batalla decisiva de la galaxia continúa"] {
		t.Fatalf("frase post-ED en estilo 'Gokuh' debía limpiarse de edRepeated por afterEdSong")
	}
	if !buuProf.matchesPreviewPhrase("la batalla decisiva de la galaxia continúa") {
		t.Fatalf("esperaba aprender frase preview post-ED en estilo 'Gokuh', got %+v", buuProf.PreviewPhrases)
	}
	d244 := buuDiags[244]
	if d244.Preview == nil || d244.Preview.Start != 1453.6 || d244.Preview.End != 1477.3 {
		t.Fatalf("ep 244 Preview = %+v, want [1453.6, 1477.3]", d244.Preview)
	}
	if d244.Ed == nil || d244.Ed.Start != 1353.8 || d244.Ed.End != 1453.6 {
		t.Fatalf("ep 244 ED = %+v, want [1353.8, 1453.6] (bridged across 13.6s instrumental tail)", d244.Ed)
	}
}
