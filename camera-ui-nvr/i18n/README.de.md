# VION NVR

Der Videorekorder von VION: Er zeichnet Ihre Kameras auf und speichert das Archiv auf Ihrem eigenen Server.

## Funktionen

- Zeichnet jede Kamera durchgehend, bei Ereignis (mit den Sekunden davor und danach) oder auf Anfrage auf: Eine manuelle Aufzeichnung läuft 1 bis 120 Minuten, standardmäßig 5.
- Zeigt das Archiv auf einer Zeitleiste mit einem Kalender der aufgezeichneten Tage, Pause, Geschwindigkeit und Vorschaubildern.
- Speichert Erkennungsereignisse mit Vorschaubildern, Filtern, Favoriten und Heatmap.
- Fasst Ereignisse eines Besuchs von mehreren Kameras zu einer Episode zusammen, zum Beispiel eine Person, die vom Tor zur Tür geht.
- Exportiert einen Abschnitt als MP4, als Zeitraffer oder mehrere Kameras zugleich als ZIP-Datei.
- Kann Ereignisse vom Assistenzmodell beschreiben lassen: Sie finden sie per Text in der „KI-Suche“ und erhalten die Beschreibung als Benachrichtigung.
- Findet mit einem beliebigen Satz, was in den Aufzeichnungen geschieht, zum Beispiel „eine Person ist gestürzt“: dafür braucht es den Dienst VION Video auf Ihrem Rechner mit NVIDIA-Karte.

## Voraussetzungen

- Der VION-Cloud-Tarif des Serverbesitzers bestimmt, wie viele Kameras aufzeichnen dürfen und wie lange das Archiv aufbewahrt wird. Ein Server ohne Verknüpfung mit VION Cloud nutzt seine lokalen Limits.
- Für KI-Beschreibungen: ein Assistenzmodell, das Bilder versteht (Einstellungen → Assistent), und die Freigabe für VION NVR.
- Für die Suche nach Handlungen: ein Rechner mit NVIDIA-Karte im Heimnetz und darauf der Dienst VION Video.

## Einstellungen

- „Aufzeichnungen aufbewahren, Tage“: Ältere Videos und Ereignisse werden automatisch gelöscht, außer Favoriten; nicht länger, als der Tarif erlaubt. Eine einzelne Kamera kann in ihren Einstellungen eine eigene Frist haben.
- „Hohe Auflösung aufbewahren, Tage“: Das Video in hoher Auflösung geht früher, das in niedriger bleibt: Auf dieselbe Festplatte passen mehr Tage.
- „Videos der Favoriten, GB“: wie viel Video von Favoriten nach der Frist bleibt.
- „Archivlimit, GB“ und „Minimaler freier Speicherplatz, %“: Überschreitet das Archiv das Limit oder ist weniger Speicherplatz frei, werden die ältesten Aufzeichnungen gelöscht.
- „Ton aufzeichnen“: speichert den Ton der Kameras im Archiv; standardmäßig aus.
- „Adresse des VION-Video-Dienstes“ und sein Schlüssel: schalten die Suche nach Handlungen ein. Darunter steht, ob der Dienst antwortet und wie viel vom Archiv er angesehen hat.
