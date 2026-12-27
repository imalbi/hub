// Italian text the owner reads about the link between the PC and the server.
export const linkRefused = {
  title: 'Il server non accetta questo PC',
  body: 'Il server risponde ma rifiuta il collegamento. Controlla in Dispositivi che il PC sia ancora abbinato e che abbia la stessa versione.',
};

export const tokenRefusedInFallback = {
  title: 'Il PC lavora ancora sulla copia',
  body: "Il server è tornato ma l'abbinamento del PC non vale più. Rifallo per riportare le modifiche sul server.",
};

export const nodeTokenExpiring = (name: string, expiresAt: number) => ({
  title: `Il collegamento con ${name} scade il ${new Date(expiresAt).toLocaleDateString('it-IT')}`,
  summary: "Rifai l'abbinamento prima di quel giorno, o il computer smette di sincronizzarsi con il server.",
});

export const deviceTokenExpiring = (name: string, expiresAt: number) => ({
  title: `L'abbinamento di ${name} scade il ${new Date(expiresAt).toLocaleDateString('it-IT')}`,
  summary: "Rifai l'abbinamento prima di quel giorno, o il dispositivo non entra più in Hub.",
});
