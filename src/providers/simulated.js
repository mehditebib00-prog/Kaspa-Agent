// Simulated providers for DEMO_MODE when a channel isn't connected. They never pretend
// to be real: every result is flagged simulated:true and the UI labels it.
class SimulatedNotificationProvider {
  constructor() {
    this.name = "simulated";
    this.live = false;
  }
  learnConversation() {}
  async sendOwnerAlert() {
    return { sent: false, simulated: true, channel: "simulated" };
  }
  async sendOwnerConfirmation() {
    return { sent: false, simulated: true, channel: "simulated" };
  }
  async sendOwnerText() {
    return { sent: false, simulated: true, channel: "simulated" };
  }
  isFromOwner() {
    return false; // real webhook traffic can never match a simulated owner
  }
}

class SimulatedSocialProvider {
  constructor() {
    this.name = "simulated-instagram";
    this.live = false;
  }
  async publishFraudAlert() {
    return { postId: `sim_${Date.now()}`, url: null, status: "SIMULATED", mediaUrl: null, response: { simulated: true } };
  }
  async getPostUrl() {
    return { url: null, status: "SIMULATED" };
  }
}

class SimulatedGroupChannel {
  constructor() {
    this.name = "simulated-telegram-group";
    this.live = false;
  }
  async send() {
    return { sent: false, simulated: true, postId: null, platformMessageId: null };
  }
  async resolveMessageId() {
    return null;
  }
  isFromGroup() {
    return false; // real webhook traffic never matches a simulated group
  }
}

module.exports = { SimulatedNotificationProvider, SimulatedSocialProvider, SimulatedGroupChannel };
