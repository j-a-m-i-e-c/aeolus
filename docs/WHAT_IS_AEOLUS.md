# What is Aeolus?

**Aeolus lets you build one operating screen for the equipment at a place.** It runs on a computer there, listens to what the equipment reports and carries out the routines you give it. You can use it from a browser on the local network.

Imagine you have rainwater in a shed tank, a pump that moves it uphill and a smaller tank that feeds the house by gravity. You're about to leave for the day. You want to know whether there's enough water up top, whether you can spare some from the shed and whether the pump worked the last time you asked.

You could walk to both tanks. You could also put those questions on one screen.

![Water Management after a simulated transfer. The header tank reads 75%, the source reads 81% and the status reports zero flow after a 500 litre batch.](media/water-management.webp)

*The Water Management screen in the Aeolus showcase. The tanks, pump and flow meter are simulated. The controls in the gold box let you change conditions in the demonstration.*

## What happens when I press the button?

In this example the header tank holds 5,000 litres. It starts at 65%, or 3,250 litres. You press **Transfer 500 L**.

1. **Can we do it?** The project looks at the water available above the shed's reserve, the space left in the header tank and the battery information. It can reduce the amount or explain why the transfer can't start.
2. **Is water moving?** Aeolus asks the pump to start. A separate meter reports flow. While you watch, the display counts litres towards the target.
3. **Has it stopped?** At the target the project asks the pump to stop and looks for zero flow. In this run the header tank reached 3,750 litres, or **75%**.
4. **What happened while I was away?** You can open **Evidence** to see the commands and the readings that matched them. A separate project records tank levels every five minutes so you can look back over a longer period.

The distinction matters when something goes wrong. A pump controller can receive a message while a pipe is empty. If the expected reading never arrives, the outcome may be uncertain. Check the equipment before trying again. Even a working flow meter only tells you about water passing that meter. The tank has its own level sensor.

## Who decides what the screen does?

Someone who understands the site decides what the operator needs to see and what should happen on a button press, a schedule or a new reading. A developer puts those rules and the screen together in an **Automation Project**. Each installation can have many projects. A project can also do a quiet job, such as recording readings, with no screen of its own.

An administrator can give people access to the tabs they need. Someone checking the tanks can use a finished panel without writing code or seeing every device setting. Building a new kind of panel or changing the rules takes programming.

Once a project works, you can export it and take it to a second property. An administrator there can inspect the instructions, match the pump and meter to the local equipment and decide when to switch it on. Installing a copy leaves it switched off.

Water is only one example. In the [stage show demonstration](../demo/seed/projects/stage-show-sequencer/), the operator needs the next lighting cue, a way to stop effects and a clear indication of whether an effect is available. The underlying software is the same. The person running a show has no use for a picture of a water tank.

## What do I need on site?

- **A computer that stays on.** A small Linux computer such as a Raspberry Pi can run Aeolus. You open the dashboard from another device on the network. Closing the browser leaves the routines running.
- **A way to hear from the equipment.** Aeolus understands messages from compatible sensors and controllers, including ones you build yourself. It also has integrations for devices such as Philips Hue lights and Kasa plugs. Check the particular equipment before buying anything. Some products need an adapter or new software to talk to them.
- **Someone to look after it.** You control access, updates and backups. The site's computer, power and local network are part of the system. If that computer stops, routines running on it stop too.

## What if the internet goes out?

A tank sensor and pump that communicate locally can still work together. You can view their local dashboard while the site network is available. No Aeolus cloud account is required.

A weather feed from the internet will stop receiving updates. Equipment that depends on its manufacturer's online service retains that dependency. A local copy of yesterday's reading can still be on screen, so check when a value was last reported before relying on it.

## Where does it fit today?

Aeolus is **early alpha software** for people developing and supervising their own systems on a trusted network. Use independent equipment for essential protections such as cutting power to a dry pump. A demonstration of a working screen cannot establish how a particular installation will behave in the field.

If you're curious, [try the simulated site without hardware](../README.md#explore-without-hardware). If you're deciding whether to build on it, [Why Aeolus?](WHY_AEOLUS.md) describes the engineering choices and their costs.

[Back to the project](../README.md) · [All documentation](README.md)
