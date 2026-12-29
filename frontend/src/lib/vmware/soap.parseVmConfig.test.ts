import { describe, it, expect } from "vitest"
import { buildVmdkDownloadUrl, decodeXmlText, parseVmConfig } from "./soap"

/** A property collector answer reduced to what parseVmConfig reads for disks. */
function answer(devices: string): string {
  return `<propSet><name>name</name><val>ipva</val></propSet>` +
    `<propSet><name>config.hardware.device</name><val>${devices}</val></propSet>`
}
const ctrl = (type: string, key: number, bus: number) => `<VirtualDevice xsi:type="${type}"><key>${key}</key><busNumber>${bus}</busNumber></VirtualDevice>`
const disk = (key: number, ctrlKey: number, unit: number, label: string) =>
  `<VirtualDevice xsi:type="VirtualDisk"><key>${key}</key><deviceInfo><label>${label}</label></deviceInfo>` +
  `<backing><fileName>[ds] ipva/${label}.vmdk</fileName></backing><controllerKey>${ctrlKey}</controllerKey><unitNumber>${unit}</unitNumber>` +
  `<capacityInBytes>1073741824</capacityInBytes></VirtualDevice>`

describe("parseVmConfig disk bus position", () => {
  it("keeps the controller key and unit number of an IDE disk", () => {
    // The four-disk appliance of the field case: ide0:0, ide0:1, ide1:0, ide1:1.
    const xml = answer(
      ctrl("VirtualIDEController", 200, 0) + ctrl("VirtualIDEController", 201, 1) +
      disk(3000, 200, 0, "hd-boot") + disk(3001, 200, 1, "hd-cf") + disk(3002, 201, 0, "hd-flash") + disk(3003, 201, 1, "hd-dump"),
    )
    const cfg = parseVmConfig(xml)
    expect(cfg.disks.map(d => [d.controllerType, d.controllerKey, d.unitNumber])).toEqual([
      ["ide", 200, 0], ["ide", 200, 1], ["ide", 201, 0], ["ide", 201, 1],
    ])
  })

  it("leaves the position undefined when the answer carries none", () => {
    const xml = answer(ctrl("VirtualLsiLogicController", 1000, 0) +
      `<VirtualDevice xsi:type="VirtualDisk"><key>2000</key><backing><fileName>[ds] vm/vm.vmdk</fileName></backing><capacityInBytes>1</capacityInBytes></VirtualDevice>`)
    const [d] = parseVmConfig(xml).disks
    expect(d.controllerKey).toBeUndefined()
    expect(d.unitNumber).toBeUndefined()
  })
})

describe("parseVmConfig CBT state", () => {
  const withCbt = (val: string) => answer("") + `<propSet><name>config.changeTrackingEnabled</name><val xsi:type="xsd:boolean">${val}</val></propSet>`

  it("reports CBT the customer already enabled, so a warm job leaves it on (roadmap#57)", () => {
    expect(parseVmConfig(withCbt("true")).changeTrackingEnabled).toBe(true)
  })

  it("reports CBT off, so a warm job that enables it switches it back off", () => {
    expect(parseVmConfig(withCbt("false")).changeTrackingEnabled).toBe(false)
  })

  it("leaves the state unknown when vSphere does not return it", () => {
    expect(parseVmConfig(answer("")).changeTrackingEnabled).toBeUndefined()
  })
})

describe("parseVmConfig NICs (#317)", () => {
  const nic = (type: string, label: string, mac: string, net: string) =>
    `<VirtualDevice xsi:type="Virtual${type}"><key>4000</key><deviceInfo><label>${label}</label><summary>${net}</summary></deviceInfo><macAddress>${mac}</macAddress></VirtualDevice>`

  it("keeps the adapters in device order whatever their model", () => {
    const cfg = parseVmConfig(answer(
      nic("E1000", "Network adapter 1", "00:50:56:aa:00:01", "VM Network") +
      nic("Vmxnet3", "Network adapter 2", "00:50:56:aa:00:02", "dmz") +
      nic("E1000e", "Network adapter 3", "00:50:56:aa:00:03", "backup"),
    ))
    expect(cfg.nics).toEqual([
      { label: "Network adapter 1", type: "E1000", macAddress: "00:50:56:aa:00:01", network: "VM Network" },
      { label: "Network adapter 2", type: "Vmxnet3", macAddress: "00:50:56:aa:00:02", network: "dmz" },
      { label: "Network adapter 3", type: "E1000e", macAddress: "00:50:56:aa:00:03", network: "backup" },
    ])
  })

  it("reads the PCI slot a Linux guest names the adapter after (ens192), when vSphere gives it", () => {
    const slotted = nic("Vmxnet3", "Network adapter 1", "00:50:56:aa:00:01", "VM Network")
      .replace("</macAddress>", '</macAddress><slotInfo xsi:type="VirtualDevicePciBusSlotInfo"><pciSlotNumber>192</pciSlotNumber></slotInfo>')
    const cfg = parseVmConfig(answer(slotted + nic("E1000", "Network adapter 2", "00:50:56:aa:00:02", "dmz")))
    expect(cfg.nics.map(n => n.pciSlot)).toEqual([192, undefined])
  })

  it("reads every adapter model vSphere has, Flexible (PCNet32), VMXNET3 RDMA and SR-IOV included", () => {
    const cfg = parseVmConfig(answer(
      nic("PCNet32", "Network adapter 1", "00:50:56:99:2c:80", "vlan111") +
      nic("Vmxnet3Vrdma", "Network adapter 2", "00:50:56:99:2c:81", "rdma") +
      nic("SriovEthernetCard", "Network adapter 3", "00:50:56:99:2c:82", "sriov") +
      nic("Vmxnet", "Network adapter 4", "00:50:56:99:2c:83", "legacy"),
    ))
    expect(cfg.nics.map(n => [n.type, n.macAddress])).toEqual([
      ["PCNet32", "00:50:56:99:2c:80"],
      ["Vmxnet3Vrdma", "00:50:56:99:2c:81"],
      ["SriovEthernetCard", "00:50:56:99:2c:82"],
      ["Vmxnet", "00:50:56:99:2c:83"],
    ])
  })

  it("keeps the device order when a Flexible adapter comes first, so netN keeps its own MAC", () => {
    const cfg = parseVmConfig(answer(
      nic("PCNet32", "Network adapter 1", "00:50:56:9c:90:ed", "VM Network") +
      nic("Vmxnet2", "Network adapter 2", "00:50:56:9c:29:f9", "VM Network"),
    ))
    expect(cfg.nics.map(n => n.label)).toEqual(["Network adapter 1", "Network adapter 2"])
  })

  it("reads an adapter whose device element carries more attributes than its type", () => {
    const cfg = parseVmConfig(answer(nic("Vmxnet3", "Network adapter 1", "00:50:56:aa:00:01", "VM Network")
      .replace('xsi:type="VirtualVmxnet3"', 'xsi:type="VirtualVmxnet3" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"')))
    expect(cfg.nics.map(n => n.macAddress)).toEqual(["00:50:56:aa:00:01"])
  })

  it("does not read a non-network device as an adapter", () => {
    const cfg = parseVmConfig(answer(
      `<VirtualDevice xsi:type="VirtualVmxnet3Controller"><key>1</key><macAddress>00:50:56:aa:00:09</macAddress></VirtualDevice>` +
      nic("E1000", "Network adapter 1", "00:50:56:aa:00:01", "VM Network"),
    ))
    expect(cfg.nics.map(n => n.macAddress)).toEqual(["00:50:56:aa:00:01"])
  })
})

describe("parseVmConfig vTPM (roadmap#1)", () => {
  it("flags a source that carries a VirtualTPM device", () => {
    const tpm = `<VirtualDevice xsi:type="VirtualTPM"><key>11000</key><deviceInfo><label>Trusted Platform Module</label></deviceInfo></VirtualDevice>`
    expect(parseVmConfig(answer(ctrl("VirtualLsiLogicController", 1000, 0) + tpm)).hasVtpm).toBe(true)
    expect(parseVmConfig(answer(ctrl("VirtualLsiLogicController", 1000, 0))).hasVtpm).toBe(false)
  })
})


describe("parseVmConfig decodes the XML text of every name it reads", () => {
  const escapedAnswer =
    `<propSet><name>name</name><val>s117a O&apos;Brien &amp; Co &lt;prod&gt;</val></propSet>` +
    `<propSet><name>config.guestFullName</name><val>Other (32-bit) &quot;legacy&quot;</val></propSet>` +
    `<propSet><name>config.files.vmPathName</name><val>[Datastore] s117a O&apos;Brien/s117a O&apos;Brien.vmx</val></propSet>` +
    `<propSet><name>config.hardware.device</name><val>` +
    ctrl("VirtualLsiLogicController", 1000, 0) +
    `<VirtualDevice xsi:type="VirtualDisk"><key>2000</key><deviceInfo><label>Hard disk 1 &amp; only</label></deviceInfo>` +
    `<backing><fileName>[Datastore] s117a O&apos;Brien/s117a O&apos;Brien.vmdk</fileName></backing><controllerKey>1000</controllerKey><unitNumber>0</unitNumber>` +
    `<capacityInBytes>1048576</capacityInBytes></VirtualDevice>` +
    `<VirtualDevice xsi:type="VirtualVmxnet3"><key>4000</key><deviceInfo><label>Network adapter 1</label><summary>VM Network &amp; DMZ</summary></deviceInfo><macAddress>00:50:56:aa:bb:cc</macAddress></VirtualDevice>` +
    `</val></propSet>`

  it("gives back the apostrophe, ampersand, quotes and angle brackets of the source", () => {
    const cfg = parseVmConfig(escapedAnswer)
    expect(cfg.name).toBe("s117a O'Brien & Co <prod>")
    expect(cfg.guestOS).toBe('Other (32-bit) "legacy"')
    expect(cfg.vmPathName).toBe("[Datastore] s117a O'Brien/s117a O'Brien.vmx")
    const [d] = cfg.disks
    expect(d.label).toBe("Hard disk 1 & only")
    expect(d.fileName).toBe("[Datastore] s117a O'Brien/s117a O'Brien.vmdk")
    expect(d.datastoreName).toBe("Datastore")
    expect(d.relativePath).toBe("s117a O'Brien/s117a O'Brien.vmdk")
    expect(cfg.nics[0].network).toBe("VM Network & DMZ")
  })

  it("decodes numeric references and leaves unknown entities and plain text alone", () => {
    expect(decodeXmlText("a&#39;b&#x27;c")).toBe("a'b'c")
    expect(decodeXmlText("caf&#233;")).toBe("café")
    expect(decodeXmlText("&unknown; stays &amp; ok")).toBe("&unknown; stays & ok")
    expect(decodeXmlText("no entity here")).toBe("no entity here")
    expect(decodeXmlText("&#0; &#1114112;")).toBe("&#0; &#1114112;")
  })

  it("builds the datastore download URL from the decoded path, with the quote encoded once", () => {
    const [d] = parseVmConfig(escapedAnswer).disks
    const url = buildVmdkDownloadUrl("https://10.42.0.21", d)
    expect(url).toBe("https://10.42.0.21/folder/s117a%20O'Brien/s117a%20O'Brien-flat.vmdk?dcPath=ha-datacenter&dsName=Datastore")
    expect(url).not.toContain("%26apos")
  })
})

describe("parseVmConfig guest disks (discussion 1657)", () => {
  const props = (disks: string) => `<propSet><name>name</name><val>vm</val></propSet><propSet><name>guest.disk</name><val xsi:type="ArrayOfGuestDiskInfo">${disks}</val></propSet>`

  it("reads the free space VMware Tools reported, and skips an entry without it", () => {
    const xml = props(
      "<GuestDiskInfo><diskPath>C:\\</diskPath><capacity>64424509440</capacity><freeSpace>21076377</freeSpace></GuestDiskInfo>" +
      "<GuestDiskInfo><diskPath>D:\\</diskPath><capacity>1024</capacity></GuestDiskInfo>")
    expect(parseVmConfig(xml).guestDisks).toEqual([{ path: "C:\\", freeBytes: 21076377 }])
  })

  it("is empty when the guest never reported its disks", () => {
    expect(parseVmConfig("<propSet><name>name</name><val>vm</val></propSet>").guestDisks).toEqual([])
  })
})
