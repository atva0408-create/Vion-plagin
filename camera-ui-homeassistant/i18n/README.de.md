# VION Home

Verbindet VION mit Ihrem Smart Home: VION Home oder jedem Home Assistant. Das Haus wird aus VION gesteuert, seine Sensoren arbeiten für die Kameras, und VION-Benachrichtigungen gehen über das Haus hinaus.

## Funktionen

- Fügt dem Menü die Seite **VION Home** hinzu: Seiten aus Kacheln mit Kameras, Ereignissen, Räumen, Geräten, Szenen und der Tür. Jeder hat seine eigenen; ein Administrator kann eine für alle freigeben
- Schaltet von dort Licht, Steckdosen, Rollos, Klima, Lautsprecher, Ventilatoren, Staubsauger, Schlösser, Tore und die Alarmanlage und startet Szenen, Skripte und Tasten. Was jemanden hereinlässt, wird noch einmal gefragt
- Öffnet VION Home selbst in einem Fenster von VION, ganz oder eine seiner Seiten als Kachel: mit dem eigenen Konto von VION Home, im Heimnetz
- Zeigt jedem nur, was ein Administrator freigegeben hat (Reiter **Zugriff**): das ganze Haus, einzelne Räume oder Geräte, zum Ansehen oder zum Schalten; Schlösser, Tore, Sirenen und Alarmanlage werden eigens erlaubt
- Führt die nutzbaren Home-Assistant-Entitäten im Bereich „Entdeckt“ der Seite „Sensoren“ auf, mit Name, Typ und Raum; Sie übernehmen die gewünschten
- Macht aus Entitäten für Bewegung, Anwesenheit, Kontakt, Türklingel, Rauch, Wasserleck, Gas, Kohlenmonoxid und weiteren unterstützten Entitäten VION-Sensoren, die Sie Kameras als Auslöser der Erkennung zuweisen können
- Übernimmt Schlösser, Garagentore, Alarmzentralen, Schalter, Lampen und Sirenen als Bedienelemente: Schalten in VION schaltet sie in Home Assistant
- Bietet die Benachrichtigungsdienste von Home Assistant (Companion-App, Telegram und weitere) unter „Einstellungen“ > „Benachrichtigungen“ als Ziele an
- Behält einen Sensor samt Kamera-Zuweisungen, wenn seine Entität in Home Assistant umbenannt wird, und markiert ihn als entfernt, wenn die Entität dort gelöscht wird
- Bietet niemals Entitäten an, die VION selbst an Home Assistant weitergegeben hat

## Voraussetzungen

- Entweder der Code, den VION Home anzeigt (Tab **Verbindung**): Das Haus verbindet sich dann selbst, auch von einem anderen Ort, Adresse und Token entfallen. Der Server muss mit VION Cloud verbunden sein
- Oder ein langlebiges Zugriffstoken, erstellt in Ihrem Profil von VION Home oder Home Assistant unter „Sicherheit“
- Keine Eingaben, wenn VION als Add-on von Home Assistant läuft: Das Plugin verbindet sich selbst
- Für Bilder in Benachrichtigungen und das Öffnen des Ereignisses per Tipp auf die Benachrichtigung: die VION-Integration für Home Assistant

## Einstellungen

- **Verbindung**: die per Code gekoppelten Häuser, ihr Zustand, Koppeln und Entkoppeln
- **Zugriff**: wer was im Haus sieht und schaltet; Administratoren haben alles
- **Adresse des Hauses**: die Adresse von VION Home oder Home Assistant einschließlich Port
- **Zugriffstoken**: das langlebige Zugriffstoken
- **Ausgeschlossene Entitäten**: kommagetrennte Entitäts-IDs, die nicht zur Übernahme angeboten werden sollen
